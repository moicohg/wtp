import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// ── Config ───────────────────────────────────────────────────────────────────
// La anon/publishable key es segura de exponer en el cliente para lecturas
// (RLS solo permite SELECT en prospects/messages). vendors y agents también
// aceptan escritura anon porque este panel todavía no tiene una capa de auth
// propia — ver supabase/migrations/20260907010000_agents_and_canales.sql.
// Antes de exponer este dashboard fuera de tu red, ponle autenticación.

const SUPABASE_URL = 'https://znalzptpffnbnzuckiid.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_OyjpoUWipe8vJL5GNgQjWw_WVtmGGFE';
const FUNCTIONS_URL = `${SUPABASE_URL}/functions/v1`;

// App de Meta para "Continuar con Facebook" al conectar un canal (Embedded Signup).
// Ambos valores son públicos. Mientras estén vacíos el botón queda oculto y solo
// funciona la conexión manual con token.
//   META_APP_ID:    developers.facebook.com → tu app → Configuración → Básica
//   META_CONFIG_ID: Facebook Login for Business → Configuraciones (plantilla WhatsApp Embedded Signup)
const META_APP_ID = '1350768843578933';
const META_CONFIG_ID = '1336210358399020';
const FB_SDK_VERSION = 'v25.0';

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ── Estado ───────────────────────────────────────────────────────────────────

const PLACEHOLDER_INFO = {};

const AGENT_STATUS_META = {
  listo: { icon: '⚡', label: 'Listo para vender', color: 'ok', desc: 'Recibís leads y ofertas de reasignación' },
  atendiendo: { icon: '🎧', label: 'Atendiendo cliente', color: 'cold', desc: 'Atendiendo un lead activamente' },
  pausa: { icon: '☕', label: 'Pausa breve', color: 'warn', desc: 'Pausa temporal — máximo 10 minutos' },
  fuera_de_atencion: { icon: '🌙', label: 'Fuera de atención', color: 'off', desc: 'No recibís leads ni ofertas' },
  inactivo_sistema: { icon: '⛔', label: 'Inactivo (sistema)', color: 'danger' },
  difusiones: { icon: '📣', label: 'Enviando difusiones', color: 'purple' },
};
const AGENT_STATUS_ORDER = ['listo', 'atendiendo', 'pausa', 'fuera_de_atencion', 'inactivo_sistema', 'difusiones'];
// Estados que un vendedor puede elegirse a sí mismo desde el selector rápido
// del topbar (los otros dos los pone el sistema: inactividad y difusiones).
const MANUAL_STATUS_ORDER = ['listo', 'atendiendo', 'pausa', 'fuera_de_atencion'];

// ── Login por teléfono (vendedores) ──────────────────────────────────────────
// Espejo exacto de supabase/functions/_shared/phone.ts: el vendedor se crea en
// Auth con un correo sintético derivado de su número E.164, y aquí se deriva
// el mismo correo para iniciar sesión (sin SMS). Cualquier cambio va en ambos.
const VENDOR_LOGIN_DOMAIN = 'vendedor.invalid';
const E164_RE = /^\+[1-9][0-9]{6,14}$/;

function normalizePhone(dial, number) {
  const cc = String(dial ?? '').replace(/\D/g, '');
  const n = String(number ?? '').replace(/\D/g, '').replace(/^0+/, '');
  if (!cc || !n) return null;
  const e164 = `+${cc}${n}`;
  return E164_RE.test(e164) ? e164 : null;
}

function vendorLoginEmail(e164) {
  return `${e164.replace(/\D/g, '')}@${VENDOR_LOGIN_DOMAIN}`;
}

const COUNTRY_CODES = [
  { iso: 'PE', name: 'Perú', dial: '51' },
  { iso: 'MX', name: 'México', dial: '52' },
  { iso: 'CO', name: 'Colombia', dial: '57' },
  { iso: 'AR', name: 'Argentina', dial: '54' },
  { iso: 'CL', name: 'Chile', dial: '56' },
  { iso: 'EC', name: 'Ecuador', dial: '593' },
  { iso: 'BO', name: 'Bolivia', dial: '591' },
  { iso: 'VE', name: 'Venezuela', dial: '58' },
  { iso: 'UY', name: 'Uruguay', dial: '598' },
  { iso: 'PY', name: 'Paraguay', dial: '595' },
  { iso: 'BR', name: 'Brasil', dial: '55' },
  { iso: 'PA', name: 'Panamá', dial: '507' },
  { iso: 'CR', name: 'Costa Rica', dial: '506' },
  { iso: 'GT', name: 'Guatemala', dial: '502' },
  { iso: 'SV', name: 'El Salvador', dial: '503' },
  { iso: 'HN', name: 'Honduras', dial: '504' },
  { iso: 'NI', name: 'Nicaragua', dial: '505' },
  { iso: 'DO', name: 'Rep. Dominicana', dial: '1' },
  { iso: 'PR', name: 'Puerto Rico', dial: '1' },
  { iso: 'CU', name: 'Cuba', dial: '53' },
  { iso: 'US', name: 'Estados Unidos', dial: '1' },
  { iso: 'CA', name: 'Canadá', dial: '1' },
  { iso: 'ES', name: 'España', dial: '34' },
  { iso: 'PT', name: 'Portugal', dial: '351' },
  { iso: 'IT', name: 'Italia', dial: '39' },
  { iso: 'FR', name: 'Francia', dial: '33' },
  { iso: 'DE', name: 'Alemania', dial: '49' },
  { iso: 'GB', name: 'Reino Unido', dial: '44' },
];

const flagEmoji = (iso) => String.fromCodePoint(...[...iso].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));

function fillDialSelects() {
  const options = COUNTRY_CODES.map((c) => `<option value="${c.dial}" ${c.iso === 'PE' ? 'selected' : ''}>${flagEmoji(c.iso)} ${c.name} +${c.dial}</option>`).join('');
  document.querySelectorAll('#login-dial, #agent-dial, #nc-dial').forEach((sel) => (sel.innerHTML = options));
}

// ── Roles y permisos ─────────────────────────────────────────────────────────
// Solo define los permisos disponibles y cómo se agrupan en la UI de
// Configuración › Roles. No se hacen cumplir en ningún lado todavía — quedan
// listos para usarse cuando el panel tenga login real (ver migración
// 20260916000000_roles.sql).

const PERMISSION_CATEGORIES = [
  {
    key: 'leads', label: 'Leads y contactos',
    permissions: [
      { key: 'leads.view', label: 'Ver leads', desc: 'Ver el listado de leads, sus negociaciones, etiquetas y campos personalizados.' },
      { key: 'leads.edit', label: 'Editar leads', desc: 'Crear, editar y eliminar leads y negociaciones, y gestionar su calificación.' },
      { key: 'leads.assign', label: 'Asignar leads', desc: 'Asignar y reasignar leads entre vendedores.' },
      { key: 'leads.create_contacts', label: 'Crear contactos', desc: 'Crear contactos nuevos y reactivar contactos dados de baja.' },
      { key: 'leads.manage_tags', label: 'Gestionar etiquetas', desc: 'Crear y eliminar las etiquetas de la empresa.' },
    ],
  },
  {
    key: 'messaging', label: 'Mensajería y campañas',
    permissions: [
      { key: 'messaging.view_broadcasts', label: 'Ver difusiones', desc: 'Entrar a Difusiones y ver el historial de campañas.' },
      { key: 'messaging.send_broadcasts', label: 'Enviar difusiones', desc: 'Crear, enviar y cancelar campañas masivas.' },
      { key: 'messaging.manage_templates', label: 'Gestionar plantillas', desc: 'Sincronizar plantillas con el proveedor y generarlas con IA.' },
      { key: 'messaging.manage_automations', label: 'Gestionar automatizaciones', desc: 'Crear y administrar automatizaciones de seguimiento.' },
    ],
  },
  {
    key: 'agenda', label: 'Agenda y prioridad',
    permissions: [
      { key: 'agenda.view_priority_queue', label: 'Ver cola de prioridad', desc: 'Usar la cola de prioridad: ver a quién atender primero y posponer.' },
      { key: 'agenda.manage', label: 'Gestionar agenda', desc: 'Gestionar la agenda de citas y conectar Google Calendar.' },
    ],
  },
  {
    key: 'analytics', label: 'Analítica',
    permissions: [
      { key: 'analytics.dashboard', label: 'Ver dashboard / analíticas', desc: 'Ver el dashboard de analítica (un vendedor solo ve sus propios datos).' },
      { key: 'analytics.ai_usage', label: 'Ver consumo de IA', desc: 'Ver el consumo y costo de IA (un vendedor solo ve el suyo).' },
    ],
  },
  {
    key: 'metrics', label: 'Métricas',
    permissions: [
      { key: 'metrics.view', label: 'Ver métricas', desc: 'Ver el embudo comercial y las metas (un vendedor solo ve el suyo).' },
      { key: 'metrics.manage', label: 'Gestionar métricas', desc: 'Editar metas, inversión, ajustes manuales y alertas del embudo.' },
    ],
  },
  {
    key: 'config', label: 'Configuración e integraciones',
    warn: 'Cambia la configuración de toda la empresa, no solo el trabajo del vendedor.',
    permissions: [
      { key: 'config.manage_channels', label: 'Gestionar canales', desc: 'Conectar, editar y eliminar canales, y asignarles vendedores.' },
      { key: 'config.migrate_channels', label: 'Migrar canales', desc: 'Migrar canales entre proveedores.' },
      { key: 'config.ai_settings', label: 'Configurar IA', desc: 'Configurar la integración de IA: clave de API y encendido por canal.' },
      { key: 'config.alerts', label: 'Gestionar alertas', desc: 'Configurar las alertas de leads sin responder.' },
      { key: 'config.products', label: 'Editar productos', desc: 'Crear, editar y eliminar productos del catálogo.' },
    ],
  },
  {
    key: 'users', label: 'Administración de usuarios',
    danger: 'Permite administrar vendedores y roles. Quien tiene «Gestionar roles» puede otorgarse cualquier otro permiso.',
    permissions: [
      { key: 'users.manage_users', label: 'Gestionar usuarios', desc: 'Administrar los vendedores de la empresa.' },
      { key: 'users.manage_roles', label: 'Gestionar roles', desc: 'Crear y editar roles, y asignárselos a los usuarios.' },
    ],
  },
];

const ALL_PERMISSION_KEYS = PERMISSION_CATEGORIES.flatMap((c) => c.permissions.map((p) => p.key));
const ALL_PERMISSIONS_BY_KEY = Object.fromEntries(PERMISSION_CATEGORIES.flatMap((c) => c.permissions.map((p) => [p.key, p])));

const ROLE_TEMPLATES = {
  vendedor: {
    label: 'Vendedor',
    description: 'Trabaja sus leads, su agenda y ve sus propios resultados.',
    permissions: [
      'leads.view', 'leads.edit', 'leads.create_contacts', 'leads.manage_tags',
      'messaging.view_broadcasts', 'messaging.manage_automations',
      'agenda.view_priority_queue', 'agenda.manage',
      'analytics.dashboard', 'analytics.ai_usage', 'metrics.view',
    ],
  },
  supervisor: {
    label: 'Supervisor',
    description: 'Lo de Vendedor, más reparto de leads, campañas y automatizaciones.',
    permissions: [
      'leads.view', 'leads.edit', 'leads.assign', 'leads.create_contacts', 'leads.manage_tags',
      'messaging.view_broadcasts', 'messaging.send_broadcasts', 'messaging.manage_templates', 'messaging.manage_automations',
      'agenda.view_priority_queue', 'agenda.manage',
      'analytics.dashboard', 'analytics.ai_usage', 'metrics.view',
    ],
  },
  administrador: {
    label: 'Administrador',
    description: 'Control total, incluida la gestión de usuarios y roles.',
    warn: true,
    permissions: [...ALL_PERMISSION_KEYS],
  },
  blank: {
    label: 'Empezar en blanco',
    description: 'Elige los permisos uno por uno.',
    permissions: [],
  },
};

// Etapas que se pueden elegir en la alerta por cambio de etapa: las columnas de la empresa, menos "Nuevo".
const availEtapaMeta = () => Object.fromEntries(ETAPA_OPTIONS.filter((o) => o.value).map((o) => [o.value, o.label]));

const AUTOMATION_TEMPLATES = {
  silencio: {
    label: 'Reactivar lead que no responde — 10 días',
    description: 'Para el seguimiento automático por silencio: retoma la conversación con un mensaje distinto a los ~2, 5 y 10 días.',
    steps: [
      { day: 1, title: 'Retomar', hour: 10, message: 'Hola {{nombre}} 👋 ¿Pudiste revisar lo que conversamos? Si te quedó alguna duda, te la resuelvo por aquí.' },
      { day: 4, title: 'Aportar valor', hour: 11, message: '{{nombre}}, te cuento que tenemos opciones nuevas que podrían encajar con lo que buscas. ¿Te comparto los detalles?' },
      { day: 9, title: 'Cierre amable', hour: 10, message: '{{nombre}}, no quiero insistirte de más 🙂 Si más adelante retomas la búsqueda, escríbeme por aquí y te ayudo al toque.' },
    ],
  },
  webinar: {
    label: 'Webinar — 14 días',
    description: 'Seguimiento de invitación a webinar: invitación, recordatorio con beneficio, caso de éxito y last call.',
    steps: [
      { day: 1, title: 'Invitación', hour: 10, message: 'Hola {{nombre}} 👋 Te invitamos a nuestro webinar gratuito. Cupos limitados, ¿te reservo un lugar?' },
      { day: 3, title: 'Recordatorio con beneficio', hour: 11, message: 'Hola {{nombre}}, quedan pocos cupos para el webinar. Los asistentes acceden a un beneficio exclusivo el mismo día 🎁 ¿Te apunto?' },
      { day: 5, title: 'Caso de éxito', hour: 10, message: '{{nombre}}, en el último webinar varios participantes concretaron su inversión en menos de un mes. Me encantaría que veas cómo lo lograron. ¿Te reservo el cupo?' },
      { day: 12, title: 'Last call', hour: 10, message: '{{nombre}}, último aviso: el webinar es muy pronto y estamos cerrando la lista. ¿Confirmo tu asistencia? ✅' },
    ],
  },
  promocion: {
    label: 'Promoción — 7 días',
    description: 'Seguimiento corto para promociones con fecha límite: anuncio, beneficio concreto y cierre por urgencia.',
    steps: [
      { day: 1, title: 'Anuncio de promoción', hour: 10, message: 'Hola {{nombre}} 👋 Lanzamos una promoción especial por tiempo limitado. ¿Te comparto los detalles?' },
      { day: 3, title: 'Beneficio concreto', hour: 11, message: '{{nombre}}, la promo incluye condiciones especiales de financiamiento que rara vez ofrecemos. ¿Conversamos hoy?' },
      { day: 6, title: 'Cierre por urgencia', hour: 10, message: '{{nombre}}, mañana termina la promoción. No quiero que la pierdas si estabas interesado/a. ¿Te llamo?' },
    ],
  },
  lanzamiento: {
    label: 'Lanzamiento — 10 días',
    description: 'Seguimiento para lanzamiento de proyecto/producto: expectativa, revelación, prueba social y última oportunidad.',
    steps: [
      { day: 1, title: 'Expectativa', hour: 10, message: 'Hola {{nombre}} 👋 Estamos por lanzar algo que creemos que te va a interesar mucho. ¿Quieres ser de los primeros en conocerlo?' },
      { day: 4, title: 'Revelación', hour: 11, message: '{{nombre}}, ¡ya está aquí! Te comparto la información del lanzamiento con condiciones preferenciales para los primeros interesados.' },
      { day: 7, title: 'Prueba social', hour: 10, message: '{{nombre}}, la acogida ha sido increíble: ya se reservó gran parte de la primera etapa. ¿Te separo una opción antes de que se agote?' },
      { day: 10, title: 'Última oportunidad', hour: 10, message: '{{nombre}}, cerramos la etapa de pre-venta esta semana. Es la última oportunidad con estas condiciones. ¿Coordinamos una llamada?' },
    ],
  },
};

const state = {
  stages: [], // columnas del tablero (pipeline_stages)
  section: 'canales-lista',
  vendors: [],
  agents: [],
  me: null, // sesión: { user, profile, organization, agent, isAdmin, isSuperAdmin, permissions }
  handledVendorIds: new Set(), // canales donde el vendedor tiene leads (reparto)
  loginModeAttempt: null, // 'empresa' | 'vendedor' — pestaña con la que se intentó entrar
  profiles: [], // usuarios (profiles) visibles: los de mi empresa, o todos si soy super-admin
  organizations: [], // solo super-admin (sección Empresas)
  expandedOrgIds: new Set(),
  agentModalOrgId: null, // super-admin creando un usuario en otra empresa
  configTab: 'vendedores',
  roles: [],
  expandedRoleIds: new Set(),
  roleModalMode: 'create',
  editingRoleId: null,
  roleModalPermissions: new Set(),
  roleModalOpenCats: new Set(),
  roleModalTemplate: null,
  vendorId: null, // vendor seleccionado en la pestaña Prospectos
  configVendorId: null, // vendor que se está editando en el modal de Configuración
  assignVendorId: null, // vendor que se está editando en el modal de Asignar
  prospects: [],
  filter: 'TODOS',
  search: '',
  sortKey: 'score',
  sortDir: 'desc',
  activeProspectId: null,
  channel: null,
  threadChannel: null,

  // Dashboard
  dashTab: 'hoy',
  dashboardRows: [],

  // Bandeja Global / chats por asesor
  inboxRows: [],
  inboxVendorLock: null, // set = viendo los chats de UN asesor puntual (sidebar)
  inboxTab: 'todos',
  inboxSearch: '',
  inboxFilters: {
    canales: new Set(),
    etapas: new Set(),
    etiquetas: new Set(),
    vendedores: new Set(),
  },
  inboxDateMode: 'last_message_at',
  inboxDateRange: { start: null, end: null }, // rango aplicado
  calendarBase: new Date(new Date().getFullYear(), new Date().getMonth(), 1), // primer mes visible del picker
  calendarPick: { start: null, end: null }, // selección en curso, antes de "Aplicar"
  inboxSortByScore: false,
  inboxChannel: null,
  activeDrawerProspect: null,
};

const AVATAR_COLORS = ['#128c7e', '#e07a3f', '#3763d6', '#a24fc9', '#c9455a', '#0e9488', '#8a6d3b'];

Object.assign(state, {
  // Vista de chat de un canal (3 paneles, sidebar > vendor:<id>)
  channelVendorId: null,
  channelProspects: [],
  channelTab: 'chats',
  channelSearch: '',
  channelActiveProspectId: null,
  channelProspectsRealtime: null,
  channelThreadRealtime: null,
  ciTags: [], // etiquetas del prospecto abierto en el panel "Info del cliente" (edición en curso)
  ciCalif: { necesidad: null, inversion: null, urgencia: null, autoridad: null }, // puntos de la rúbrica de calificación (edición en curso)
  customFields: [], // definición global de campos personalizados (compartida en todos los canales/chats)
  ciCustomValues: {}, // valores del prospecto abierto: { [custom_field_id]: value } (edición en curso)

  products: [],
  productsSearch: '',

  catalogFiles: [],
  catalogSearch: '',
  catalogChannelFilter: '',
  catalogMultiSelect: false,
  catalogSelectedIds: new Set(),

  automations: [],
  automationTemplateKey: null,
  automationPending: null, // { name, template, ignore_exit_on_conversion, steps } — entre el editor y el paso de audiencia

  availTab: 'tiempo-real',
  availRangeDays: 7,
  availColaRows: [],
  availAssigningProspectId: null,
  availSettings: null, // fila singleton de availability_settings
  availAlertPhones: [], // edición en curso (antes de "Guardar configuración")
  availAlertEtapas: [],

  // Composer: grabación de nota de voz
  mediaRecorder: null,
  recordingChunks: [],
});

// ── DOM refs ─────────────────────────────────────────────────────────────────

const sidenavEl = document.getElementById('sidenav');
const sidenavVendorsEl = document.getElementById('sidenav-vendors');
const topbarTitle = document.getElementById('topbar-title');

const viewDashboard = document.getElementById('view-dashboard');
const viewAgenda = document.getElementById('view-agenda');
const dashKpiLeads = document.getElementById('dash-kpi-leads');
const dashKpiVentas = document.getElementById('dash-kpi-ventas');
const dashKpiDepositar = document.getElementById('dash-kpi-depositar');
const dashKpiConversion = document.getElementById('dash-kpi-conversion');
const dashTabsEl = document.getElementById('dash-tabs');
const dashPanelEl = document.getElementById('dash-panel');

const viewCanales = document.getElementById('view-canales');
const viewLeads = document.getElementById('view-leads');
const viewInbox = document.getElementById('view-inbox');
const viewChannel = document.getElementById('view-channel');
const channelContactsEl = document.getElementById('channel-contacts');
const channelSearchInput = document.getElementById('channel-search');
const channelThreadEmptyEl = document.getElementById('channel-thread-empty');
const channelThreadEl = document.getElementById('channel-thread');
const channelThreadBodyEl = document.getElementById('channel-thread-body');
const ctAvatar = document.getElementById('ct-avatar');
const ctName = document.getElementById('ct-name');
const ctPhone = document.getElementById('ct-phone');
const ctPerfilTrigger = document.getElementById('ct-perfil-trigger');
const ctPerfilDot = document.getElementById('ct-perfil-dot');
const ctPerfilLabel = document.getElementById('ct-perfil-label');
const ctPerfilPanel = document.getElementById('ct-perfil-panel');
const ctEtapaTrigger = document.getElementById('ct-etapa-trigger');
const ctEtapaIcon = document.getElementById('ct-etapa-icon');
const ctEtapaLabel = document.getElementById('ct-etapa-label');
const ctEtapaPanel = document.getElementById('ct-etapa-panel');
const ctOrigenTrigger = document.getElementById('ct-origen-trigger');
const ctOrigenIcon = document.getElementById('ct-origen-icon');
const ctOrigenLabel = document.getElementById('ct-origen-label');
const ctOrigenPanel = document.getElementById('ct-origen-panel');
const ciOrigenDetalle = document.getElementById('ci-origen-detalle');
const ctIaToggle = document.getElementById('ct-ia-toggle');

const PERFIL_OPTIONS = [
  { value: 'nuevo', label: 'Nuevo', color: '#6b7280' },
  { value: 'inversionista', label: 'Inversionista', color: '#e0a83f' },
  { value: 'desarrollador', label: 'Desarrollador', color: '#1a9c5b' },
  { value: 'agente', label: 'Agente', color: '#d1352a' },
  { value: 'familia', label: 'familia', color: '#3763d6' },
];

// De dónde vino el lead (prospects.origen). facebook_ads lo marca solo el CRM al detectar un anuncio
// de click-a-WhatsApp; el resto lo marca la persona. Sin valor = sin clasificar.
const ORIGEN_OPTIONS = [
  { value: '', label: 'Sin clasificar', icon: '📍', color: '#6b7280' },
  { value: 'facebook_ads', label: 'Anuncio de Facebook', icon: '📣', color: '#1877f2' },
  { value: 'campo', label: 'Campo (calle)', icon: '🚶', color: '#15803d' },
  { value: 'referido', label: 'Referido', icon: '🤝', color: '#9333ea' },
  { value: 'otro', label: 'Otro', icon: '🏷️', color: '#6b7280' },
];
const origenMeta = (v) => ORIGEN_OPTIONS.find((o) => o.value === (v ?? '')) ?? ORIGEN_OPTIONS[0];

// Columnas del tablero (etapas). Vienen de pipeline_stages de la empresa (loadStages); esta lista es
// el respaldo mientras cargan. value '' = "Nuevo" (en la base, etapa null). Ver migración 20261130300000.
const DEFAULT_STAGES = [
  { key: 'nuevo', label: 'Nuevo', icon: '🆕', color: '#6b7280', is_system: true },
  { key: 'calificado', label: 'Calificado', icon: '🔥', color: '#d1352a', is_system: true },
  { key: 'cotizado', label: 'Cotizado', icon: '🧾', color: '#0891b2', is_system: true },
  { key: 'cita_agendada', label: 'Cita agendada', icon: '📅', color: '#7c3aed', is_system: true },
  { key: 'negociacion', label: 'Negociación', icon: '🤝', color: '#ea580c', is_system: true },
  { key: 'lote_separado', label: 'Lote separado', icon: '📌', color: '#16a34a', is_system: true },
  { key: 'por_depositar', label: 'Por depositar', icon: '📦', color: '#e0a83f', is_system: true },
  { key: 'venta', label: 'Venta', icon: '🛒', color: '#3763d6', is_system: true },
  { key: 'seguimiento', label: 'En seguimiento', icon: '🔁', color: '#0e7490', is_system: true },
  { key: 'nutricion', label: 'Nutrición', icon: '❄️', color: '#64748b', is_system: true },
  { key: 'lead_perdido', label: 'Lead perdido', icon: '🏷️', color: '#6b7280', is_system: true },
];
const stageToOption = (st) => ({ value: st.key === 'nuevo' ? '' : st.key, label: st.label, icon: st.icon, color: st.color });
let ETAPA_OPTIONS = DEFAULT_STAGES.map(stageToOption);
const etapaLabel = (key) => (ETAPA_OPTIONS.find((o) => o.value === (key ?? '')) ?? ETAPA_OPTIONS[0]).label;
// Visibilidad por canal (migración 20261201700000): vendor_ids vacío = todos; hidden_vendor_ids = todos menos esos.
const visibleForVendor = (row, vendorId) =>
  !vendorId || ((!row.vendor_ids?.length || row.vendor_ids.includes(vendorId)) && !(row.hidden_vendor_ids ?? []).includes(vendorId));
// Columnas que ve un canal (Nuevo siempre).
function etapaOptionsFor(vendorId) {
  if (!vendorId || !state.stages?.length) return ETAPA_OPTIONS;
  const keys = new Set(state.stages.filter((st) => st.key === 'nuevo' || visibleForVendor(st, vendorId)).map((st) => (st.key === 'nuevo' ? '' : st.key)));
  return ETAPA_OPTIONS.filter((o) => keys.has(o.value));
}
const channelComposer = document.getElementById('channel-composer');
const channelComposerInput = document.getElementById('channel-composer-input');
const composerStatus = document.getElementById('composer-status');
const composerEmojiBtn = document.getElementById('composer-emoji-btn');
const composerEmojiPanel = document.getElementById('composer-emoji-panel');
const composerEmojiSearch = document.getElementById('composer-emoji-search');
const composerEmojiGrid = document.getElementById('composer-emoji-grid');
const composerAttachBtn = document.getElementById('composer-attach-btn');
const composerAttachPanel = document.getElementById('composer-attach-panel');
const composerFileInput = document.getElementById('composer-file-input');
const composerMicBtn = document.getElementById('composer-mic-btn');
const channelInfoPane = document.getElementById('channel-info-pane');
const channelInfoForm = document.getElementById('channel-info-form');
const ciEstadoPill = document.getElementById('ci-estado-pill');
const ciTempLabel = document.getElementById('ci-temp-label');
const ciTempScore = document.getElementById('ci-temp-score');
const ciTempFill = document.getElementById('ci-temp-fill');
const ciAgent = document.getElementById('ci-agent');
const ciTagsList = document.getElementById('ci-tags-list');
const ciTagInput = document.getElementById('ci-tag-input');
const ciTagsAddBtn = document.getElementById('ci-tags-add');
const ciZona = document.getElementById('ci-zona');
const ciPresupuesto = document.getElementById('ci-presupuesto');
const ciNotas = document.getElementById('ci-notas');
const ciStatus = document.getElementById('ci-status');
const ciCustomFieldsList = document.getElementById('ci-customfields-list');
const ciCustomFieldAddBtn = document.getElementById('ci-customfield-add-btn');

const customfieldOverlay = document.getElementById('customfield-overlay');
const customfieldForm = document.getElementById('customfield-form');
const customfieldStatus = document.getElementById('customfield-status');
const cfTypeTrigger = document.getElementById('cf-type-trigger');
const cfTypeTriggerIcon = document.getElementById('cf-type-trigger-icon');
const cfTypeTriggerLabel = document.getElementById('cf-type-trigger-label');
const cfTypePanel = document.getElementById('cf-type-panel');
const cfTypeValue = document.getElementById('cf-type-value');
const cfOptionsGroup = document.getElementById('cf-options-group');

const viewPlaceholder = document.getElementById('view-placeholder');
const placeholderIcon = document.getElementById('placeholder-icon');
const placeholderTitle = document.getElementById('placeholder-title');
const placeholderText = document.getElementById('placeholder-text');


const viewProductos = document.getElementById('view-productos');
const productsSearchInput = document.getElementById('products-search');
const productsListEl = document.getElementById('products-list');
const productsNewBtn = document.getElementById('products-new-btn');
const productsAutofillBtn = document.getElementById('products-autofill-btn');

const productOverlay = document.getElementById('product-overlay');
const productForm = document.getElementById('product-form');
const productStatus = document.getElementById('product-status');

const autofillOverlay = document.getElementById('autofill-overlay');
const autofillForm = document.getElementById('autofill-form');
const autofillStatus = document.getElementById('autofill-status');

const viewCatalogo = document.getElementById('view-catalogo');
const catalogChannelFilterSelect = document.getElementById('catalog-channel-filter');
const catalogAnalyzeBtn = document.getElementById('catalog-analyze-btn');
const catalogMultiToggle = document.getElementById('catalog-multi-toggle');
const catalogSearchInput = document.getElementById('catalog-search');
const catalogBulkBar = document.getElementById('catalog-bulk-bar');
const catalogBulkCount = document.getElementById('catalog-bulk-count');
const catalogBulkDeleteBtn = document.getElementById('catalog-bulk-delete-btn');
const catalogListEl = document.getElementById('catalog-list');
const catalogNewBtn = document.getElementById('catalog-new-btn');

const catalogOverlay = document.getElementById('catalog-overlay');
const catalogForm = document.getElementById('catalog-form');
const catalogStatus = document.getElementById('catalog-status');
const catalogVendorChecklist = document.getElementById('catalog-vendor-checklist');

const catalogAnalyzeOverlay = document.getElementById('catalog-analyze-overlay');
const catalogAnalyzeForm = document.getElementById('catalog-analyze-form');
const catalogAnalyzeStatus = document.getElementById('catalog-analyze-status');
const catalogAnalyzeVendorSelect = document.getElementById('catalog-analyze-vendor');

const viewAutomatizacion = document.getElementById('view-automatizacion');
const automationsListEl = document.getElementById('automations-list');
const automationNewBtn = document.getElementById('automation-new-btn');

const automationTemplateOverlay = document.getElementById('automation-template-overlay');
const automationTemplateListEl = document.getElementById('automation-template-list');
const automationScratchBtn = document.getElementById('automation-scratch-btn');

const automationEditorOverlay = document.getElementById('automation-editor-overlay');
const automationEditorForm = document.getElementById('automation-editor-form');
const automationEditorStatus = document.getElementById('automation-editor-status');
const automationNameInput = document.getElementById('automation-name-input');
const automationStepsListEl = document.getElementById('automation-steps-list');
const automationIgnoreExitInput = document.getElementById('automation-ignore-exit');
const automationAddStepBtn = document.getElementById('automation-add-step-btn');
const automationBackBtn = document.getElementById('automation-back-btn');

const automationAudienceOverlay = document.getElementById('automation-audience-overlay');
const audienceTempChipsEl = document.getElementById('audience-temp-chips');
const audienceEtapaChipsEl = document.getElementById('audience-etapa-chips');
const audienceScoreMinInput = document.getElementById('audience-score-min');
const audienceScoreMaxInput = document.getElementById('audience-score-max');
const audiencePreviewBtn = document.getElementById('audience-preview-btn');
const audiencePreviewResult = document.getElementById('audience-preview-result');
const automationAudienceStatus = document.getElementById('automation-audience-status');
const automationSaveDraftBtn = document.getElementById('automation-save-draft-btn');
const automationActivateBtn = document.getElementById('automation-activate-btn');

const viewDisponibilidad = document.getElementById('view-disponibilidad');
const viewIntegraciones = document.getElementById('view-integraciones');
const viewCentroIa = document.getElementById('view-centro-ia');
const integGhlUrl = document.getElementById('integ-ghl-url');
const integGhlCopy = document.getElementById('integ-ghl-copy');
const viewConfiguracion = document.getElementById('view-configuracion');
const configVendorsTbody = document.getElementById('config-vendors-tbody');
const configTabsEl = document.getElementById('config-tabs');
const configPanels = {
  vendedores: document.getElementById('config-panel-vendedores'),
  roles: document.getElementById('config-panel-roles'),
};
const rolesTbody = document.getElementById('roles-tbody');
const roleOverlay = document.getElementById('role-overlay');
const roleForm = document.getElementById('role-form');
const roleModalTitle = document.getElementById('role-modal-title');
const roleModalSubtitle = document.getElementById('role-modal-subtitle');
const roleTemplatePicker = document.getElementById('role-template-picker');
const roleNameInput = document.getElementById('role-name-input');
const rolePermissionsList = document.getElementById('role-permissions-list');
const rolePermissionsCount = document.getElementById('role-permissions-count');
const roleSubmitBtn = document.getElementById('role-submit-btn');
const roleStatus = document.getElementById('role-status');
const availQueueBadge = document.getElementById('avail-queue-badge');
const availQueueCount = document.getElementById('avail-queue-count');
const availQueueWord = document.getElementById('avail-queue-word');
const availTabsEl = document.getElementById('avail-tabs');
const availTabColaBadge = document.getElementById('avail-tab-cola-badge');
const availPanels = {
  'tiempo-real': document.getElementById('avail-panel-tiempo-real'),
  kpis: document.getElementById('avail-panel-kpis'),
  cola: document.getElementById('avail-panel-cola'),
  config: document.getElementById('avail-panel-config'),
};

const availStatusKpisEl = document.getElementById('avail-status-kpis');
const availAgentCardsEl = document.getElementById('avail-agent-cards');

const availRangeTrigger = document.getElementById('avail-range-trigger');
const availRangePanel = document.getElementById('avail-range-panel');
const availRangeLabel = document.getElementById('avail-range-label');
const availAgentCountEl = document.getElementById('avail-agent-count');
const availKpiGridEl = document.getElementById('avail-kpi-grid');
const availDetailTbody = document.getElementById('avail-detail-tbody');

const availColaBanner = document.getElementById('avail-cola-banner');
const availColaListEl = document.getElementById('avail-cola-list');

const availModeRadios = document.querySelectorAll('input[name="avail-mode"]');
const availModeStatus = document.getElementById('avail-mode-status');
const availPriorityTbody = document.getElementById('avail-priority-tbody');
const availAlertPill = document.getElementById('avail-alert-pill');
const availAlertToggle = document.getElementById('avail-alert-toggle');
const availAlertHint = document.getElementById('avail-alert-hint');
const availPhoneInput = document.getElementById('avail-phone-input');
const availPhoneAddBtn = document.getElementById('avail-phone-add-btn');
const availPhoneListEl = document.getElementById('avail-phone-list');
const availEtapasTrigger = document.getElementById('avail-etapas-trigger');
const availEtapasPanel = document.getElementById('avail-etapas-panel');
const availEtapasListEl = document.getElementById('avail-etapas-list');
const availMinutesChipsEl = document.getElementById('avail-minutes-chips');
const availMinutesInput = document.getElementById('avail-minutes-input');
const availPreviewEtapa = document.getElementById('avail-preview-etapa');
const availPreviewTimeout = document.getElementById('avail-preview-timeout');
const availPreviewTimeoutNote = document.getElementById('avail-preview-timeout-note');
const availConfigStatus = document.getElementById('avail-config-status');
const availConfigSaveBtn = document.getElementById('avail-config-save-btn');

const availAssignOverlay = document.getElementById('avail-assign-overlay');
const availAssignLeadName = document.getElementById('avail-assign-lead-name');
const availAssignSelect = document.getElementById('avail-assign-select');
const availAssignStatus = document.getElementById('avail-assign-status');
const availAssignConfirmBtn = document.getElementById('avail-assign-confirm-btn');

const inboxSearchInput = document.getElementById('inbox-search');
const inboxCanalesTrigger = document.querySelector('.filter-trigger[data-filter="canales"]');
const inboxFechasTrigger = document.getElementById('fp-fechas-trigger');
const inboxFechasCalendarsEl = document.getElementById('fp-fechas-calendars');
const inboxEtiquetasSearchInput = document.getElementById('fp-etiquetas-search');
const inboxSortBtn = document.getElementById('inbox-sort-score');
const inboxListEl = document.getElementById('inbox-list');
const inboxCountTodos = document.getElementById('inbox-count-todos');
const inboxCountPrestados = document.getElementById('inbox-count-prestados');

const INBOX_UNASSIGNED = '__sin_asignar__';

const manageForm = document.getElementById('manage-form');
const manageStatus = document.getElementById('manage-status');

const vendorSelect = document.getElementById('vendor-select');
const tbody = document.getElementById('prospects-tbody');
const filtersEl = document.getElementById('filters');
const searchInput = document.getElementById('search');
const tableHead = document.querySelector('#prospects-table thead');

const drawerOverlay = document.getElementById('drawer-overlay');
const drawerName = document.getElementById('drawer-name');
const prospectFacts = document.getElementById('prospect-facts');
const messagesThread = document.getElementById('messages-thread');

const settingsOverlay = document.getElementById('settings-overlay');
const settingsTitle = document.getElementById('settings-title');
const settingsForm = document.getElementById('settings-form');
const settingsStatus = document.getElementById('settings-status');

const vendorOverlay = document.getElementById('vendor-overlay');
const vendorForm = document.getElementById('vendor-form');
const vendorStatus = document.getElementById('vendor-status');
const vendorConnectionType = document.getElementById('vf-connection-type');
const vendorEvolutionFields = document.getElementById('vf-evolution-fields');
const vendorMetaFields = document.getElementById('vf-meta-fields');
const vendorConnectionHint = document.getElementById('vf-connection-hint');
const vendorSubmitBtn = document.getElementById('vendor-submit-btn');
const vendorMetaPhoneNumberIdInput = document.getElementById('vf-meta-phone-number-id');
const vendorMetaWabaIdInput = document.getElementById('vf-meta-waba-id');
const vendorMetaAccessTokenInput = document.getElementById('vf-meta-access-token');
const vendorFbConnect = document.getElementById('vf-fb-connect');
const vendorFbConnectBtn = document.getElementById('vf-fb-connect-btn');
const vendorFbCoexistBtn = document.getElementById('vf-fb-coexist-btn');
const vendorManual = document.getElementById('vf-manual');
const FB_CONNECT_ENABLED = Boolean(META_APP_ID && META_CONFIG_ID);

const VENDOR_CONNECTION_COPY = {
  evolution: {
    hint: 'Al crear el canal te mostramos un código QR para vincular tu WhatsApp.',
    submitLabel: 'Crear canal y generar QR',
  },
  meta: {
    hint: 'Conexión oficial vía WhatsApp Business Cloud API. Pega el token permanente que generaste desde tu Meta Business dashboard.',
    submitLabel: 'Conectar con Meta',
  },
};

function updateVendorFormConnectionType() {
  const type = vendorConnectionType.value;
  const isMeta = type === 'meta';

  vendorEvolutionFields.hidden = isMeta;
  vendorMetaFields.hidden = !isMeta;
  vendorFbConnect.hidden = !(isMeta && FB_CONNECT_ENABLED);
  // El SDK se precarga para que FB.login corra dentro del clic (si no, el navegador bloquea el popup).
  if (isMeta && FB_CONNECT_ENABLED) loadFacebookSdk().catch(() => {});

  // Con Facebook disponible, el token manual queda plegado y el botón de enviar solo sirve para eso.
  if (isMeta && !FB_CONNECT_ENABLED) vendorManual.open = true;
  const manualMode = isMeta && (!FB_CONNECT_ENABLED || vendorManual.open);
  vendorMetaPhoneNumberIdInput.required = manualMode;
  vendorMetaWabaIdInput.required = manualMode;
  vendorMetaAccessTokenInput.required = manualMode;
  vendorSubmitBtn.hidden = isMeta && !manualMode;

  document.querySelectorAll('.conn-card').forEach((card) => {
    const on = card.dataset.type === type;
    card.classList.toggle('is-selected', on);
    card.setAttribute('aria-checked', String(on));
  });

  const copy = VENDOR_CONNECTION_COPY[type] ?? VENDOR_CONNECTION_COPY.evolution;
  vendorConnectionHint.textContent = isMeta && FB_CONNECT_ENABLED
    ? 'Conexión oficial de WhatsApp Business. Elige una de las dos opciones con Facebook; no necesitas pegar ningún token.'
    : copy.hint;
  vendorSubmitBtn.textContent = copy.submitLabel;
}

const agentOverlay = document.getElementById('agent-overlay');
const agentForm = document.getElementById('agent-form');
const agentStatus = document.getElementById('agent-status');

const assignOverlay = document.getElementById('assign-overlay');
const assignForm = document.getElementById('assign-form');
const assignSelect = document.getElementById('assign-select');
const assignStatus = document.getElementById('assign-status');

// ── Formato ──────────────────────────────────────────────────────────────────

const fmtMoney = (n, currency) => {
  if (n === null || n === undefined) return '—';
  try {
    return new Intl.NumberFormat('es-MX', { style: 'currency', currency: currency || 'MXN', maximumFractionDigits: 0 }).format(n);
  } catch {
    return `$${n.toLocaleString('es-MX')} ${currency || ''}`;
  }
};

const fmtDate = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString('es-MX', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
};

const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ── Avisos y diálogos propios (reemplazan alert/confirm/prompt del navegador) ──
const TOAST_ICONS = { ok: '✓', err: '!', info: 'i' };

function toast(message, type = 'info') {
  let host = document.getElementById('toast-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toast-host';
    document.body.appendChild(host);
  }
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'err' ? 'alert' : 'status');
  el.innerHTML = `<span class="toast-icon">${TOAST_ICONS[type]}</span><span class="toast-text">${escapeHtml(message)}</span>`;
  host.appendChild(el);
  const close = () => {
    el.classList.add('toast-out');
    setTimeout(() => el.remove(), 200);
  };
  el.addEventListener('click', close);
  setTimeout(close, type === 'err' ? 6000 : 3000);
}

// Sustituto directo de alert(): deduce el tipo por el texto.
function notify(message) {
  const text = String(message ?? '');
  toast(text.replace(/\s*✓$/, ''), /✓/.test(text) ? 'ok' : /^(No se pudo|Error)/.test(text) ? 'err' : 'info');
}

function openDialog({ title, message, input, okLabel, danger }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.innerHTML = `
      <div class="modal modal-sm dialog">
        <div class="drawer-header"><h2>${escapeHtml(title)}</h2></div>
        <form class="settings-form" autocomplete="off">
          <p class="dialog-message">${escapeHtml(message)}</p>
          ${input ? `<input class="dialog-input" name="value" type="${input.type || 'text'}" placeholder="${escapeHtml(input.placeholder || '')}" />` : ''}
          <div class="dialog-actions">
            <button type="button" class="btn btn-ghost" data-cancel>Cancelar</button>
            <button type="submit" class="btn btn-primary${danger ? ' btn-org-danger-solid' : ''}">${escapeHtml(okLabel)}</button>
          </div>
        </form>
      </div>`;
    const done = (value) => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(value);
    };
    const form = overlay.querySelector('form');
    const onKey = (ev) => {
      if (ev.key === 'Escape') done(input ? null : false);
    };
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) done(input ? null : false);
    });
    overlay.querySelector('[data-cancel]').addEventListener('click', () => done(input ? null : false));
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      done(input ? form.elements.value.value : true);
    });
    document.body.appendChild(overlay);
    (form.elements.value || form.querySelector('button[type=submit]')).focus();
  });
}

// Sustituto de confirm(): devuelve una promesa con true/false.
function confirmDialog(message) {
  const verb = (message.match(/^¿?([A-Za-zÁÉÍÓÚáéíóúñ]+)/)?.[1] ?? 'Aceptar');
  const danger = /^¿?(Eliminar|Desactivar|Cancelar|Sacar)/.test(message);
  const okLabel = verb === 'Cerrar' ? 'Cerrar sesión' : verb;
  return openDialog({ title: danger ? 'Confirmar acción' : 'Confirmar', message, okLabel, danger });
}

// Sustituto de prompt(): devuelve el texto o null si se cancela.
function promptDialog(message, { type = 'text', okLabel = 'Aceptar' } = {}) {
  return openDialog({ title: message, message: '', input: { type }, okLabel });
}

// Cualquier mensaje de estado "… ✓" (Guardado ✓, Configuración guardada ✓…) también sale como aviso flotante.
new MutationObserver((mutations) => {
  for (const m of mutations) {
    const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
    if (!el?.classList?.contains('settings-status') && !/status$/.test(el?.id ?? '')) continue;
    const text = el.textContent.trim();
    if (text.endsWith('✓')) toast(text.replace(/\s*✓$/, ''), 'ok');
  }
}).observe(document.body, { childList: true, characterData: true, subtree: true });

const initials = (name) =>
  (name || '?')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join('') || '?';

const colorFor = (id) => {
  let hash = 0;
  for (const ch of String(id)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
};

// ── Navegación (sidebar) ──────────────────────────────────────────────────────

// Canales que el usuario puede abrir: admin → todos los de su empresa;
// vendedor → los que tiene asignados y aquellos donde le tocaron leads por el
// reparto (state.handledVendorIds). Dentro del canal solo ve sus propios chats
// porque RLS filtra los prospectos.
function visibleVendors() {
  if (!state.me) return [];
  if (state.me.isAdmin) return state.vendors;
  const agentId = state.me.agent?.id;
  if (!agentId) return [];
  return state.vendors.filter((v) => v.assigned_agent_id === agentId || state.handledVendorIds.has(v.id));
}

// Canales donde el vendedor tiene al menos un lead (RLS ya limita las filas a los suyos).
async function loadHandledVendorIds() {
  state.handledVendorIds = new Set();
  if (!state.me || state.me.isAdmin) return;
  const { data } = await supabase.from('prospects').select('vendor_id').limit(1000);
  state.handledVendorIds = new Set((data ?? []).map((r) => r.vendor_id));
}

function renderSidenavVendors() {
  sidenavVendorsEl.innerHTML = (can('leads.view') ? visibleVendors() : [])
    .map(
      (v) =>
        `<button class="sidenav-subitem" data-section="vendor:${v.id}" type="button" title="${escapeHtml(v.name)}">${escapeHtml(v.name)}</button>`
    )
    .join('');
  syncSidenavActive();
}

function syncSidenavActive() {
  const canalesParentActive = state.section === 'canales-lista' || state.section.startsWith('vendor:');
  sidenavEl.querySelectorAll('.sidenav-item, .sidenav-subitem').forEach((el) => {
    const isCanalesParent = el.classList.contains('is-parent');
    const matches = isCanalesParent ? canalesParentActive : el.dataset.section === state.section;
    el.classList.toggle('is-active', matches);
  });
}

// ── Secciones por empresa ────────────────────────────────────────────────────
// Módulos opcionales que el dueño de la plataforma habilita al dar acceso a una empresa.
// Canales y Configuración siempre están. Espejo de supabase/functions/_shared/sections.ts.
const PLAN_SECTIONS = [
  { key: 'dashboard', label: 'Dashboard', desc: 'KPIs de leads, ventas y embudo' },
  { key: 'agenda', label: 'Agenda', desc: 'Cola priorizada y citas detectadas por la IA' },
  { key: 'bandeja-global', label: 'Bandeja global', desc: 'Todos los chats de la empresa en un solo lugar' },
  { key: 'leads', label: 'Leads', desc: 'Tabla de prospectos por canal' },
  { key: 'productos', label: 'Productos', desc: 'Catálogo con precios y autocompletado por IA' },
  { key: 'catalogo-ia', label: 'Catálogo IA', desc: 'Archivos que la IA envía a los clientes' },
  { key: 'automatizacion', label: 'Automatización', desc: 'Cadencias de mensajes' },
  { key: 'disponibilidad', label: 'Disponibilidad', desc: 'Estado del equipo y alertas' },
  { key: 'metricas', label: 'Métricas', desc: 'Embudo diario, semanal y mensual con metas y alertas' },
];
const PLAN_SECTION_KEYS = PLAN_SECTIONS.map((s) => s.key);

// enabled_sections null = todas.
function sectionEnabled(key) {
  const enabled = state.me?.organization?.enabled_sections;
  return !enabled || enabled.includes(key);
}

function renderSectionPicker(container, enabled) {
  container.innerHTML = PLAN_SECTIONS.map(
    (s) => `<label class="section-check"><input type="checkbox" value="${s.key}" ${!enabled || enabled.includes(s.key) ? 'checked' : ''} />
      <span><b>${s.label}</b><small>${s.desc}</small></span></label>`
  ).join('');
}

// Todas marcadas = null (todas, incluidas las futuras); si no, la lista elegida.
function readSectionPicker(container) {
  const chosen = [...container.querySelectorAll('input:checked')].map((i) => i.value);
  return chosen.length === PLAN_SECTION_KEYS.length ? null : chosen;
}

const sectionsSummary = (o) => {
  const n = o.enabled_sections ? o.enabled_sections.length : PLAN_SECTION_KEYS.length;
  return `${n} de ${PLAN_SECTION_KEYS.length} secciones`;
};

// Permiso mínimo para entrar a cada sección (el servidor lo hace cumplir de
// todos modos vía RLS; esto solo evita mostrar pantallas vacías).
const SECTION_PERMS = {
  dashboard: ['analytics.dashboard'],
  agenda: ['agenda.view_priority_queue'],
  'canales-lista': ['config.manage_channels'],
  leads: ['leads.view'],
  'bandeja-global': ['leads.view'],
  productos: ['config.products'],
  'catalogo-ia': ['config.products'],
  automatizacion: ['messaging.manage_automations'],
  metricas: ['metrics.view'],
  'centro-ia': ['config.ai_settings'],
  integraciones: ['config.manage_channels'],
  configuracion: ['users.manage_users', 'users.manage_roles'],
};

function sectionAllowed(section) {
  if (section === 'empresas') return Boolean(state.me?.isSuperAdmin);
  if (section.startsWith('vendor:')) {
    const id = section.slice('vendor:'.length);
    return can('leads.view') && visibleVendors().some((v) => v.id === id);
  }
  if (PLAN_SECTION_KEYS.includes(section) && !sectionEnabled(section)) return false;
  const perms = SECTION_PERMS[section];
  return !perms || perms.some(can);
}

function defaultSection() {
  return (
    ['canales-lista', 'bandeja-global', 'leads', 'dashboard', 'productos', 'automatizacion'].find(sectionAllowed) ||
    (sectionAllowed('disponibilidad') ? 'disponibilidad' : 'configuracion')
  );
}

async function setSection(section) {
  if (!sectionAllowed(section)) section = defaultSection();
  state.section = section;
  syncSidenavActive();

  const isCanales = section === 'canales-lista';
  const isLeads = section === 'leads';
  const isInbox = section === 'bandeja-global';
  const isChannel = section.startsWith('vendor:');
  const isDashboard = section === 'dashboard';
  const isAgenda = section === 'agenda';
  const isProductos = section === 'productos';
  const isCatalogo = section === 'catalogo-ia';
  const isAutomatizacion = section === 'automatizacion';
  const isDisponibilidad = section === 'disponibilidad';
  const isMetricas = section === 'metricas';
  const isIntegraciones = section === 'integraciones';
  const isCentroIa = section === 'centro-ia';
  const isConfiguracion = section === 'configuracion';
  const isEmpresas = section === 'empresas';
  const isPlaceholder =
    !isCanales &&
    !isLeads &&
    !isInbox &&
    !isChannel &&
    !isDashboard &&
    !isAgenda &&
    !isProductos &&
    !isCatalogo &&
    !isAutomatizacion &&
    !isDisponibilidad &&
    !isMetricas &&
    !isIntegraciones &&
    !isCentroIa &&
    !isConfiguracion &&
    !isEmpresas;

  viewDashboard.hidden = !isDashboard;
  viewAgenda.hidden = !isAgenda;
  viewCanales.hidden = !isCanales;
  viewLeads.hidden = !isLeads;
  viewInbox.hidden = !isInbox;
  viewChannel.hidden = !isChannel;
  viewProductos.hidden = !isProductos;
  viewCatalogo.hidden = !isCatalogo;
  viewAutomatizacion.hidden = !isAutomatizacion;
  viewDisponibilidad.hidden = !isDisponibilidad;
  viewMetricas.hidden = !isMetricas;
  viewIntegraciones.hidden = !isIntegraciones;
  viewCentroIa.hidden = !isCentroIa;
  viewConfiguracion.hidden = !isConfiguracion;
  viewEmpresas.hidden = !isEmpresas;
  viewPlaceholder.hidden = !isPlaceholder;
  document.querySelector('[data-section-group="canales"]').hidden = !isCanales;
  document.querySelector('[data-section-group="leads"]').hidden = !isLeads;
  document.querySelector('[data-section-group="productos"]').hidden = !isProductos;
  document.querySelector('[data-section-group="catalogo-ia"]').hidden = !isCatalogo;

  if (isDashboard) {
    topbarTitle.textContent = 'Dashboard';
    await loadDashboard();
  } else if (isAgenda) {
    topbarTitle.textContent = 'Agenda';
    await loadAgenda();
  } else if (isCanales) {
    topbarTitle.textContent = 'Canales';
    loadPlanUsage();
  } else if (isLeads) {
    topbarTitle.textContent = 'Leads';
  } else if (isProductos) {
    topbarTitle.textContent = 'Productos';
    await loadProducts();
  } else if (isCatalogo) {
    topbarTitle.textContent = 'Catálogo IA';
    await loadCatalogFiles();
  } else if (isAutomatizacion) {
    topbarTitle.textContent = 'Automatización';
    await loadAutomations();
  } else if (isDisponibilidad) {
    topbarTitle.textContent = 'Disponibilidad';
    await loadAvailability();
  } else if (isMetricas) {
    topbarTitle.textContent = 'Métricas';
    await loadMetricas();
  } else if (isCentroIa) {
    topbarTitle.textContent = 'Centro IA';
    openCentroIa();
  } else if (isIntegraciones) {
    topbarTitle.textContent = 'Integraciones';
    integGhlUrl.value = location.origin + '/';
  } else if (isConfiguracion) {
    topbarTitle.textContent = 'Configuración';
    setConfigTab(can('users.manage_users') ? state.configTab : 'roles');
    await Promise.all([loadRoles(), loadProfiles()]);
    renderConfigVendedores();
    renderRolesTable();
  } else if (isEmpresas) {
    topbarTitle.textContent = 'Empresas';
    await Promise.all([loadProfiles(), loadOrganizations()]);
  } else if (section === 'bandeja-global') {
    topbarTitle.textContent = 'Bandeja Global';
    state.inboxVendorLock = null;
    inboxCanalesTrigger.disabled = false;
    await loadInbox();
  } else if (isChannel) {
    const vendorId = section.slice('vendor:'.length);
    const v = state.vendors.find((x) => x.id === vendorId);
    topbarTitle.textContent = v ? v.name : 'Chats';
    await loadChannel(vendorId);
  } else {
    const [icon, title, text] = PLACEHOLDER_INFO[section] ?? ['🚧', 'Próximamente', 'Esta sección todavía no está construida.'];
    placeholderIcon.textContent = icon;
    placeholderTitle.textContent = title;
    placeholderText.textContent = text;
    topbarTitle.textContent = title;
  }
}

sidenavEl.addEventListener('click', (ev) => {
  const btn = ev.target.closest('.sidenav-item, .sidenav-subitem');
  if (!btn || !btn.dataset.section) return;
  setSection(btn.dataset.section);
  document.body.classList.remove('nav-open');
});

// Celular: el menú lateral es un cajón que se abre con el botón ☰
document.getElementById('nav-toggle').addEventListener('click', () => document.body.classList.toggle('nav-open'));
document.getElementById('nav-backdrop').addEventListener('click', () => document.body.classList.remove('nav-open'));
document.getElementById('ct-back').addEventListener('click', () => closeChannelThread());
document.querySelector('.sidebar-footer').addEventListener('click', () => document.body.classList.remove('nav-open'));

// ── Carga de datos ───────────────────────────────────────────────────────────

// Sin ai_api_key ni meta_access_token: el cliente no necesita los secretos
// (y el lockdown revoca su lectura). ai_key_set dice si hay clave.
const VENDOR_COLUMNS =
  'id, name, phone_number, channel_type, evolution_instance_id, meta_phone_number_id, meta_waba_id, meta_verified, evolution_connected, connected_phone, evolution_disconnected_at, ai_last_ok_at, ai_error_kind, ai_error_detail, ai_error_at, ' +
  'ai_provider, ai_model, ai_key_set, ia_enabled, agente_v2, rubro, scoring_perfil, system_prompt, assigned_agent_id, keywords, organization_id, created_at, updated_at';

async function loadVendors() {
  const { data, error } = await supabase.from('vendors').select(VENDOR_COLUMNS).order('created_at', { ascending: true });
  if (error) {
    console.error('Error cargando vendors:', error.message);
    return;
  }
  state.vendors = data ?? [];
  await loadHandledVendorIds();

  const mine = visibleVendors();
  vendorSelect.innerHTML = mine
    .map((v) => `<option value="${v.id}">${escapeHtml(v.name)} · ${v.channel_type}</option>`)
    .join('');
  if (state.vendorId && !mine.some((v) => v.id === state.vendorId)) state.vendorId = null;
  if (mine.length && !state.vendorId) {
    state.vendorId = mine[0].id;
  }
  if (state.vendorId) vendorSelect.value = state.vendorId;

  renderCanalesFilter();
  syncMissingConnectedPhones();

  renderVendorCards();
  renderChannelAlert();
  renderChannelLimit();
  renderSidenavVendors();
  renderCatalogVendorOptions();
}

function renderChannelLimit() {
  const label = document.getElementById('channel-limit-label');
  const btn = document.getElementById('create-vendor-btn');
  const max = state.me?.organization?.max_channels;
  if (max === undefined || max === null) {
    label.textContent = '';
    btn.disabled = false;
    return;
  }
  const used = state.vendors.length;
  label.textContent = `${used} de ${max} canales`;
  const full = used >= max;
  btn.disabled = full;
  btn.title = full ? 'Tu empresa alcanzó su límite de canales. Pide al administrador de la plataforma ampliarlo.' : '';
}

function friendlyDbError(message) {
  const limit = String(message ?? '').match(/LIMITE_CANALES:(\d+)/);
  if (limit) return `Tu empresa alcanzó el límite de ${limit[1]} canales de WhatsApp. Pide al administrador de la plataforma ampliarlo.`;
  const agentLimit = String(message ?? '').match(/LIMITE_VENDEDORES:(\d+)/);
  if (agentLimit) return `Tu empresa alcanzó el límite de ${agentLimit[1]} vendedores. Pide al administrador de la plataforma ampliarlo.`;
  return message;
}

async function loadAgents() {
  const { data, error } = await supabase.from('agents').select('*').order('name', { ascending: true });
  if (error) {
    console.error('Error cargando agents:', error.message);
    return;
  }
  state.agents = data ?? [];

  const agentOptions = state.agents.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
  document.getElementById('m-agent').innerHTML = '<option value="">Vendedor del canal</option>' + agentOptions;
  ciAgent.innerHTML = '<option value="">Vendedor del canal</option>' + agentOptions;
  renderVendedoresFilter();
  renderStatusPill();
  renderVendorCards(); // los asesores pueden llegar después que los canales
}

// Usuarios con login. RLS: un admin ve los de su empresa; el super-admin, todos.
async function loadProfiles() {
  if (!state.me?.isSuperAdmin && !can('users.manage_users')) {
    state.profiles = [];
    return;
  }
  const { data, error } = await supabase.from('profiles').select('*').order('created_at', { ascending: true });
  if (error) {
    console.error('Error cargando profiles:', error.message);
    return;
  }
  state.profiles = data ?? [];
}

// Campos personalizados: definición global (compartida en todos los canales y
// chats); el valor de cada campo sí es por prospecto (custom_field_values).
async function loadCustomFields() {
  const { data, error } = await supabase.from('custom_fields').select('*').order('position', { ascending: true }).order('created_at', { ascending: true });
  if (error) {
    console.error('Error cargando campos personalizados:', error.message);
    return;
  }
  state.customFields = data ?? [];
  renderCustomFields();
}

// Catálogo de productos: global, se gestiona desde la sección "Productos".
async function loadProducts() {
  productsListEl.innerHTML = '<p class="muted">Cargando productos…</p>';
  const { data, error } = await supabase.from('products').select('*').order('created_at', { ascending: false });
  if (error) {
    console.error('Error cargando productos:', error.message);
    productsListEl.innerHTML = `<p class="muted">Error al cargar productos: ${escapeHtml(error.message)}</p>`;
    return;
  }
  state.products = data ?? [];
  renderProductsList();
}

function renderProductsList() {
  const q = state.productsSearch.trim().toLowerCase();
  const rows = q
    ? state.products.filter((p) => p.name.toLowerCase().includes(q) || (p.description ?? '').toLowerCase().includes(q))
    : state.products;

  if (!rows.length) {
    productsListEl.innerHTML = state.products.length
      ? `<div class="products-empty">
           <div class="products-empty-icon">📦</div>
           <h3>Sin resultados</h3>
           <p class="muted">No hay productos que coincidan con tu búsqueda.</p>
         </div>`
      : `<div class="products-empty">
           <div class="products-empty-icon">📦</div>
           <h3>Sin productos aún</h3>
           <p class="muted">Crea el primer producto para tu catálogo</p>
           <button type="button" class="btn btn-primary" id="products-empty-create-btn">＋ Crear producto</button>
         </div>`;
    if (!state.products.length) {
      document.getElementById('products-empty-create-btn')?.addEventListener('click', openProductModal);
    }
    return;
  }

  productsListEl.innerHTML = rows
    .map((p) => {
      const qty = p.quantity === null || p.quantity === undefined ? '' : `<span class="product-card-qty">Stock: ${p.quantity}</span>`;
      const desc = p.description ? `<p class="product-card-desc">${escapeHtml(p.description)}</p>` : '';
      return `
        <div class="product-card" data-id="${p.id}">
          <div class="product-card-top">
            <span class="product-card-name">${escapeHtml(p.name)}</span>
            <button type="button" class="btn-icon product-card-delete" data-delete-product="${p.id}" title="Eliminar" aria-label="Eliminar">🗑</button>
          </div>
          <span class="product-card-price">${fmtMoney(p.price, p.currency)}</span>
          ${qty}
          ${desc}
        </div>`;
    })
    .join('');
}

productsSearchInput?.addEventListener('input', () => {
  state.productsSearch = productsSearchInput.value;
  renderProductsList();
});

productsListEl?.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-delete-product]');
  if (!btn) return;
  const id = btn.dataset.deleteProduct;
  if (!await confirmDialog('¿Eliminar este producto del catálogo?')) return;
  const { error } = await supabase.from('products').delete().eq('id', id);
  if (error) {
    notify(`Error al eliminar: ${error.message}`);
    return;
  }
  state.products = state.products.filter((p) => p.id !== id);
  renderProductsList();
});

function openProductModal() {
  productForm.reset();
  productStatus.textContent = '';
  productStatus.className = 'settings-status';
  productOverlay.hidden = false;
}
function closeProductModal() {
  productOverlay.hidden = true;
}
productsNewBtn?.addEventListener('click', openProductModal);
document.getElementById('product-modal-close')?.addEventListener('click', closeProductModal);
document.getElementById('product-cancel-btn')?.addEventListener('click', closeProductModal);
productOverlay?.addEventListener('click', (ev) => {
  if (ev.target === productOverlay) closeProductModal();
});

async function createProduct(ev) {
  ev.preventDefault();
  const fd = new FormData(productForm);
  const name = String(fd.get('name') || '').trim();
  if (!name) {
    productStatus.textContent = 'El nombre del producto es obligatorio.';
    productStatus.className = 'settings-status err';
    return;
  }
  const priceRaw = fd.get('price');
  const quantityRaw = fd.get('quantity');

  productStatus.textContent = 'Creando…';
  productStatus.className = 'settings-status';

  const { error } = await supabase.from('products').insert({
    name,
    price: priceRaw === '' || priceRaw === null ? 0 : Number(priceRaw),
    currency: fd.get('currency') || 'PEN',
    quantity: quantityRaw === '' || quantityRaw === null ? null : Number(quantityRaw),
    description: String(fd.get('description') || '').trim() || null,
    url: String(fd.get('url') || '').trim() || null,
  });

  if (error) {
    productStatus.textContent = `Error: ${error.message}`;
    productStatus.className = 'settings-status err';
    return;
  }

  productStatus.textContent = 'Producto creado ✓';
  productStatus.className = 'settings-status ok';
  productForm.reset();
  await loadProducts();
  setTimeout(closeProductModal, 500);
}
productForm?.addEventListener('submit', createProduct);

function openAutofillModal() {
  autofillForm.reset();
  autofillStatus.textContent = '';
  autofillStatus.className = 'settings-status';
  autofillOverlay.hidden = false;
}
function closeAutofillModal() {
  autofillOverlay.hidden = true;
}
productsAutofillBtn?.addEventListener('click', openAutofillModal);
document.getElementById('autofill-modal-close')?.addEventListener('click', closeAutofillModal);
document.getElementById('autofill-cancel-btn')?.addEventListener('click', closeAutofillModal);
autofillOverlay?.addEventListener('click', (ev) => {
  if (ev.target === autofillOverlay) closeAutofillModal();
});

async function generateProductCatalog(ev) {
  ev.preventDefault();
  const fd = new FormData(autofillForm);
  const description = String(fd.get('description') || '').trim();
  if (!description) {
    autofillStatus.textContent = 'Cuéntanos qué vende tu negocio.';
    autofillStatus.className = 'settings-status err';
    return;
  }
  const count = Number(fd.get('count')) || 6;

  autofillStatus.textContent = 'Generando catálogo con IA…';
  autofillStatus.className = 'settings-status';

  try {
    const resp = await fetch(`${FUNCTIONS_URL}/product-autocomplete`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ description, count }),
    });
    const json = await resp.json();
    if (!resp.ok || json.error) throw new Error(json.error || `HTTP ${resp.status}`);

    const { error } = await supabase.from('products').insert(json.products);
    if (error) throw new Error(error.message);

    autofillStatus.textContent = `${json.products.length} productos generados ✓`;
    autofillStatus.className = 'settings-status ok';
    await loadProducts();
    setTimeout(closeAutofillModal, 700);
  } catch (err) {
    autofillStatus.textContent = `Error: ${err.message}`;
    autofillStatus.className = 'settings-status err';
  }
}
autofillForm?.addEventListener('submit', generateProductCatalog);

// ── Catálogo IA ──────────────────────────────────────────────────────────────
// Archivos (productos/propiedades/servicios) que la IA puede mencionar/enviar
// en chat. Cada archivo se asigna a uno o más canales (vendors.id[]).

function vendorName(id) {
  return state.vendors.find((v) => v.id === id)?.name ?? '—';
}

function renderCatalogVendorOptions() {
  const options = state.vendors.map((v) => `<option value="${v.id}">${escapeHtml(v.name)}</option>`).join('');
  catalogChannelFilterSelect.innerHTML = '<option value="">Todos los canales</option>' + options;
  catalogAnalyzeVendorSelect.innerHTML = '<option value="">Selecciona un canal…</option>' + options;

  catalogVendorChecklist.innerHTML = state.vendors.length
    ? state.vendors
        .map(
          (v) => `
        <label class="filter-option">
          <input type="checkbox" name="vendor_ids" value="${v.id}" />
          ${escapeHtml(v.name)}
        </label>`
        )
        .join('')
    : '<p class="muted filter-panel-empty">No hay canales creados todavía.</p>';
}

async function loadCatalogFiles() {
  catalogListEl.innerHTML = '<p class="muted">Cargando catálogo…</p>';
  const { data, error } = await supabase.from('catalog_files').select('*').order('created_at', { ascending: false });
  if (error) {
    console.error('Error cargando catálogo IA:', error.message);
    catalogListEl.innerHTML = `<p class="muted">Error al cargar el catálogo: ${escapeHtml(error.message)}</p>`;
    return;
  }
  state.catalogFiles = data ?? [];
  renderCatalogList();
}

function renderCatalogBulkBar() {
  const count = state.catalogSelectedIds.size;
  catalogBulkBar.hidden = !state.catalogMultiSelect || count === 0;
  catalogBulkCount.textContent = `${count} seleccionado${count === 1 ? '' : 's'}`;
}

function renderCatalogList() {
  const q = state.catalogSearch.trim().toLowerCase();
  const channel = state.catalogChannelFilter;

  const rows = state.catalogFiles.filter((f) => {
    if (channel && !(f.vendor_ids ?? []).includes(channel)) return false;
    if (q && !f.name.toLowerCase().includes(q)) return false;
    return true;
  });

  if (!rows.length) {
    catalogListEl.innerHTML = state.catalogFiles.length
      ? `<div class="products-empty">
           <div class="products-empty-icon">📖</div>
           <h3>Sin resultados</h3>
           <p class="muted">No hay archivos que coincidan con tu búsqueda o filtro.</p>
         </div>`
      : `<div class="products-empty">
           <div class="products-empty-icon">📖</div>
           <h3>Catálogo vacío</h3>
           <p class="muted">Crea un archivo a mano o usa "Analizar prompt" para detectarlos automáticamente.</p>
           <button type="button" class="btn btn-ghost" id="catalog-empty-create-btn">＋ Crear archivo</button>
         </div>`;
    if (!state.catalogFiles.length) {
      document.getElementById('catalog-empty-create-btn')?.addEventListener('click', openCatalogModal);
    }
    renderCatalogBulkBar();
    return;
  }

  catalogListEl.innerHTML = rows
    .map((f) => {
      const tags = (f.vendor_ids ?? []).map((id) => `<span class="catalog-card-tag">${escapeHtml(vendorName(id))}</span>`).join('');
      const checkbox = state.catalogMultiSelect
        ? `<input type="checkbox" class="catalog-card-check" data-select-catalog="${f.id}" ${state.catalogSelectedIds.has(f.id) ? 'checked' : ''} />`
        : '';
      return `
        <div class="product-card catalog-card" data-id="${f.id}">
          <div class="catalog-card-top">
            <div style="display:flex; align-items:flex-start; gap:8px;">
              ${checkbox}
              <span class="product-card-name">${escapeHtml(f.name)}</span>
            </div>
            <button type="button" class="btn-icon product-card-delete" data-delete-catalog="${f.id}" title="Eliminar" aria-label="Eliminar">🗑</button>
          </div>
          ${tags ? `<div class="catalog-card-tags">${tags}</div>` : '<p class="muted" style="margin:0;">Sin canales asignados</p>'}
        </div>`;
    })
    .join('');
  renderCatalogBulkBar();
}

catalogSearchInput?.addEventListener('input', () => {
  state.catalogSearch = catalogSearchInput.value;
  renderCatalogList();
});
catalogChannelFilterSelect?.addEventListener('change', () => {
  state.catalogChannelFilter = catalogChannelFilterSelect.value;
  renderCatalogList();
});
catalogMultiToggle?.addEventListener('change', () => {
  state.catalogMultiSelect = catalogMultiToggle.checked;
  state.catalogSelectedIds.clear();
  renderCatalogList();
});

catalogListEl?.addEventListener('click', async (ev) => {
  const delBtn = ev.target.closest('[data-delete-catalog]');
  if (delBtn) {
    const id = delBtn.dataset.deleteCatalog;
    if (!await confirmDialog('¿Eliminar este archivo del catálogo?')) return;
    const { error } = await supabase.from('catalog_files').delete().eq('id', id);
    if (error) {
      notify(`Error al eliminar: ${error.message}`);
      return;
    }
    state.catalogFiles = state.catalogFiles.filter((f) => f.id !== id);
    state.catalogSelectedIds.delete(id);
    renderCatalogList();
    return;
  }
});
catalogListEl?.addEventListener('change', (ev) => {
  const checkbox = ev.target.closest('[data-select-catalog]');
  if (!checkbox) return;
  const id = checkbox.dataset.selectCatalog;
  if (checkbox.checked) state.catalogSelectedIds.add(id);
  else state.catalogSelectedIds.delete(id);
  renderCatalogBulkBar();
});

catalogBulkDeleteBtn?.addEventListener('click', async () => {
  const ids = Array.from(state.catalogSelectedIds);
  if (!ids.length) return;
  if (!await confirmDialog(`¿Eliminar ${ids.length} archivo(s) del catálogo?`)) return;
  const { error } = await supabase.from('catalog_files').delete().in('id', ids);
  if (error) {
    notify(`Error al eliminar: ${error.message}`);
    return;
  }
  state.catalogFiles = state.catalogFiles.filter((f) => !ids.includes(f.id));
  state.catalogSelectedIds.clear();
  renderCatalogList();
});

function openCatalogModal() {
  catalogForm.reset();
  catalogStatus.textContent = '';
  catalogStatus.className = 'settings-status';
  catalogOverlay.hidden = false;
}
function closeCatalogModal() {
  catalogOverlay.hidden = true;
}
catalogNewBtn?.addEventListener('click', openCatalogModal);
document.getElementById('catalog-modal-close')?.addEventListener('click', closeCatalogModal);
document.getElementById('catalog-cancel-btn')?.addEventListener('click', closeCatalogModal);
catalogOverlay?.addEventListener('click', (ev) => {
  if (ev.target === catalogOverlay) closeCatalogModal();
});

async function createCatalogFile(ev) {
  ev.preventDefault();
  const fd = new FormData(catalogForm);
  const name = String(fd.get('name') || '').trim();
  if (!name) {
    catalogStatus.textContent = 'El nombre es obligatorio.';
    catalogStatus.className = 'settings-status err';
    return;
  }
  const vendorIds = fd.getAll('vendor_ids');

  catalogStatus.textContent = 'Creando…';
  catalogStatus.className = 'settings-status';

  const { error } = await supabase.from('catalog_files').insert({ name, vendor_ids: vendorIds });

  if (error) {
    catalogStatus.textContent = `Error: ${error.message}`;
    catalogStatus.className = 'settings-status err';
    return;
  }

  catalogStatus.textContent = 'Archivo creado ✓';
  catalogStatus.className = 'settings-status ok';
  catalogForm.reset();
  await loadCatalogFiles();
  setTimeout(closeCatalogModal, 500);
}
catalogForm?.addEventListener('submit', createCatalogFile);

function openCatalogAnalyzeModal() {
  catalogAnalyzeForm.reset();
  catalogAnalyzeStatus.textContent = '';
  catalogAnalyzeStatus.className = 'settings-status';
  catalogAnalyzeOverlay.hidden = false;
}
function closeCatalogAnalyzeModal() {
  catalogAnalyzeOverlay.hidden = true;
}
catalogAnalyzeBtn?.addEventListener('click', openCatalogAnalyzeModal);
document.getElementById('catalog-analyze-modal-close')?.addEventListener('click', closeCatalogAnalyzeModal);
document.getElementById('catalog-analyze-cancel-btn')?.addEventListener('click', closeCatalogAnalyzeModal);
catalogAnalyzeOverlay?.addEventListener('click', (ev) => {
  if (ev.target === catalogAnalyzeOverlay) closeCatalogAnalyzeModal();
});

async function analyzeCatalogPrompt(ev) {
  ev.preventDefault();
  const vendorId = catalogAnalyzeVendorSelect.value;
  if (!vendorId) {
    catalogAnalyzeStatus.textContent = 'Selecciona un canal.';
    catalogAnalyzeStatus.className = 'settings-status err';
    return;
  }
  const vendor = state.vendors.find((v) => v.id === vendorId);
  const prompt = (vendor?.system_prompt || '').trim();
  if (!prompt) {
    catalogAnalyzeStatus.textContent = 'Este canal no tiene un prompt configurado todavía.';
    catalogAnalyzeStatus.className = 'settings-status err';
    return;
  }

  catalogAnalyzeStatus.textContent = 'Analizando prompt con IA…';
  catalogAnalyzeStatus.className = 'settings-status';

  try {
    const resp = await fetch(`${FUNCTIONS_URL}/catalog-analyze-prompt`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ prompt }),
    });
    const json = await resp.json();
    if (!resp.ok || json.error) throw new Error(json.error || `HTTP ${resp.status}`);

    if (!json.items.length) {
      catalogAnalyzeStatus.textContent = 'No se detectaron productos o propiedades en este prompt.';
      catalogAnalyzeStatus.className = 'settings-status err';
      return;
    }

    const rows = json.items.map((it) => ({ name: it.name, vendor_ids: [vendorId] }));
    const { error } = await supabase.from('catalog_files').insert(rows);
    if (error) throw new Error(error.message);

    catalogAnalyzeStatus.textContent = `${rows.length} archivo(s) detectado(s) ✓`;
    catalogAnalyzeStatus.className = 'settings-status ok';
    await loadCatalogFiles();
    setTimeout(closeCatalogAnalyzeModal, 700);
  } catch (err) {
    catalogAnalyzeStatus.textContent = `Error: ${err.message}`;
    catalogAnalyzeStatus.className = 'settings-status err';
  }
}
catalogAnalyzeForm?.addEventListener('submit', analyzeCatalogPrompt);

// ── Motor de Automatizaciones ────────────────────────────────────────────────
// Por ahora solo se guarda la DEFINICIÓN (plantilla + pasos) como borrador.
// El motor que inscribe leads y envía los mensajes programados es una fase
// futura (todavía no decidimos cómo se inscriben los leads ni qué canal envía).

async function loadAutomations() {
  automationsListEl.innerHTML = '<p class="muted">Cargando automatizaciones…</p>';
  const { data, error } = await supabase.from('automations').select('*').order('created_at', { ascending: false });
  if (error) {
    console.error('Error cargando automatizaciones:', error.message);
    automationsListEl.innerHTML = `<p class="muted">Error al cargar: ${escapeHtml(error.message)}</p>`;
    return;
  }
  state.automations = data ?? [];
  renderAutomationsList();
  await loadFollowupSettings();
}

// ── Seguimiento automático por silencio ──────────────────────────────────────
// Configuración por empresa en followup_settings. La inscripción y el paso a nutrición los hace
// process_silence_followups() (automation-runner, cada 5 min); el aviso al asesor, lead-alerts.

const followupToggle = document.getElementById('followup-toggle');
const followupPill = document.getElementById('followup-pill');
const followupDays = document.getElementById('followup-days');
const followupAutomation = document.getElementById('followup-automation');
const followupHint = document.getElementById('followup-hint');
const followupStatus = document.getElementById('followup-status');
const followupSaveBtn = document.getElementById('followup-save-btn');
const followupResumenWa = document.getElementById('followup-resumen-wa');

function renderFollowupHint() {
  const on = followupToggle.checked;
  followupPill.textContent = on ? 'Activo' : 'Inactivo';
  followupPill.classList.toggle('is-on', on);
  const a = state.automations.find((x) => x.id === followupAutomation.value);
  const days = Number(followupDays.value);
  if (!a) {
    followupHint.textContent = 'Elige una cadencia. Si no tienes una, crea una con la plantilla "Reactivar lead que no responde".';
  } else if (a.status !== 'activa') {
    followupHint.textContent = `La cadencia "${a.name}" está en ${a.status || 'borrador'}: actívala para que salgan los mensajes.`;
  } else {
    followupHint.textContent = `Cuando el último mensaje sea nuestro y el lead lleve ${days} día${days === 1 ? '' : 's'} sin contestar, entra a "${a.name}". Solo aplica a canales QR (WhatsApp Business por Meta no permite escribir pasadas 24 h).`;
  }
}

// ── Recordatorios de citas (followup_settings.citas_*) ──────────────────────
const citasEls = {
  toggle: document.getElementById('citas-toggle'),
  pill: document.getElementById('citas-pill'),
  lugar: document.getElementById('citas-lugar'),
  recordatorio: document.getElementById('citas-recordatorio'),
  reconfirmacion: document.getElementById('citas-reconfirmacion'),
  confirmacion: document.getElementById('citas-msg-confirmacion'),
  msgRecordatorio: document.getElementById('citas-msg-recordatorio'),
  msgReconfirmacion: document.getElementById('citas-msg-reconfirmacion'),
  noAsistio: document.getElementById('citas-msg-no-asistio'),
  status: document.getElementById('citas-status'),
};
const setCitasPill = () => {
  citasEls.pill.textContent = citasEls.toggle.checked ? 'Activo' : 'Inactivo';
  citasEls.pill.classList.toggle('is-on', citasEls.toggle.checked);
};
citasEls.toggle?.addEventListener('change', setCitasPill);

function fillCitasSettings(s) {
  if (!citasEls.toggle) return;
  const pick = (sel, v) => {
    if (![...sel.options].some((o) => o.value === String(v))) sel.insertAdjacentHTML('beforeend', `<option value="${v}">${v} h antes</option>`);
    sel.value = String(v);
  };
  citasEls.toggle.checked = Boolean(s?.citas_enabled);
  citasEls.lugar.value = s?.cita_lugar_default ?? '';
  pick(citasEls.recordatorio, s?.cita_recordatorio_horas ?? 24);
  pick(citasEls.reconfirmacion, s?.cita_reconfirmacion_horas ?? 3);
  // Sin fila todavía, los textos por defecto los pone la base al guardar; se dejan vacíos y se avisa.
  citasEls.confirmacion.value = s?.cita_msg_confirmacion ?? '';
  citasEls.msgRecordatorio.value = s?.cita_msg_recordatorio ?? '';
  citasEls.msgReconfirmacion.value = s?.cita_msg_reconfirmacion ?? '';
  citasEls.noAsistio.value = s?.cita_msg_no_asistio ?? '';
  for (const el of [citasEls.confirmacion, citasEls.msgRecordatorio, citasEls.msgReconfirmacion, citasEls.noAsistio]) {
    el.placeholder = 'Se usará el mensaje por defecto';
  }
  citasEls.status.textContent = '';
  citasEls.status.className = 'settings-status';
  setCitasPill();
}

document.getElementById('citas-save-btn')?.addEventListener('click', async () => {
  const rec = Number(citasEls.recordatorio.value);
  const recon = Number(citasEls.reconfirmacion.value);
  if (recon >= rec) {
    citasEls.status.textContent = 'La reconfirmación debe ser más cerca de la cita que el recordatorio.';
    citasEls.status.className = 'settings-status err';
    return;
  }
  const row = {
    organization_id: state.me.organization.id,
    citas_enabled: citasEls.toggle.checked,
    cita_lugar_default: citasEls.lugar.value.trim() || null,
    cita_recordatorio_horas: rec,
    cita_reconfirmacion_horas: recon,
  };
  // Solo se mandan los textos escritos: vacío = se mantiene el de la base (o el por defecto).
  const msgs = {
    cita_msg_confirmacion: citasEls.confirmacion.value.trim(),
    cita_msg_recordatorio: citasEls.msgRecordatorio.value.trim(),
    cita_msg_reconfirmacion: citasEls.msgReconfirmacion.value.trim(),
    cita_msg_no_asistio: citasEls.noAsistio.value.trim(),
  };
  for (const [k, v] of Object.entries(msgs)) if (v) row[k] = v;
  citasEls.status.textContent = 'Guardando…';
  citasEls.status.className = 'settings-status';
  const { data, error } = await supabase.from('followup_settings').upsert(row, { onConflict: 'organization_id' }).select('*').single();
  if (error) {
    citasEls.status.textContent = `Error: ${error.message}`;
    citasEls.status.className = 'settings-status err';
    return;
  }
  fillCitasSettings(data);
  fillFichasSettings(data);
  fillHumanoSettings(data);
  citasEls.status.textContent = 'Guardado ✓';
  citasEls.status.className = 'settings-status ok';
});

// ── Fichas con seguimiento (followup_settings.fichas_*) ─────────────────────
const fichasClicks = document.getElementById('fichas-clicks');
const fichasMsgToggle = document.getElementById('fichas-msg-toggle');
const fichasMsg = document.getElementById('fichas-msg');
const fichasStatus = document.getElementById('fichas-status');

function fillFichasSettings(s) {
  if (!fichasClicks) return;
  fichasClicks.value = String(s?.fichas_interes_clicks ?? 3);
  fichasMsgToggle.checked = Boolean(s?.fichas_msg_enabled);
  fichasMsg.value = s?.fichas_msg ?? '';
  fichasStatus.textContent = '';
  fichasStatus.className = 'settings-status';
}

document.getElementById('fichas-save-btn')?.addEventListener('click', async () => {
  const row = {
    organization_id: state.me.organization.id,
    fichas_interes_clicks: Number(fichasClicks.value) || 3,
    fichas_msg_enabled: fichasMsgToggle.checked,
  };
  if (fichasMsg.value.trim()) row.fichas_msg = fichasMsg.value.trim();
  fichasStatus.textContent = 'Guardando…';
  fichasStatus.className = 'settings-status';
  const { data, error } = await supabase.from('followup_settings').upsert(row, { onConflict: 'organization_id' }).select('*').single();
  if (error) {
    fichasStatus.textContent = `Error: ${error.message}`;
    fichasStatus.className = 'settings-status err';
    return;
  }
  fillFichasSettings(data);
  fichasStatus.textContent = 'Guardado ✓';
  fichasStatus.className = 'settings-status ok';
});

// ── Atención humana (followup_settings.ia_pausa_horas) ──────────────────────
const humanoHoras = document.getElementById('humano-horas');
const humanoStatus = document.getElementById('humano-status');
function fillHumanoSettings(s) {
  if (!humanoHoras) return;
  const v = String(s?.ia_pausa_horas ?? 4);
  if (![...humanoHoras.options].some((o) => o.value === v)) humanoHoras.insertAdjacentHTML('beforeend', `<option value="${v}">${v} horas</option>`);
  humanoHoras.value = v;
  humanoStatus.textContent = '';
  humanoStatus.className = 'settings-status';
}
document.getElementById('humano-save-btn')?.addEventListener('click', async () => {
  humanoStatus.textContent = 'Guardando…';
  humanoStatus.className = 'settings-status';
  const { data, error } = await supabase
    .from('followup_settings')
    .upsert({ organization_id: state.me.organization.id, ia_pausa_horas: Number(humanoHoras.value) || 4 }, { onConflict: 'organization_id' })
    .select('*')
    .single();
  if (error) {
    humanoStatus.textContent = `Error: ${error.message}`;
    humanoStatus.className = 'settings-status err';
    return;
  }
  fillHumanoSettings(data);
  humanoStatus.textContent = 'Guardado ✓';
  humanoStatus.className = 'settings-status ok';
});

async function loadFollowupSettings() {
  if (!followupToggle) return;
  const { data, error } = await supabase.from('followup_settings').select('*').maybeSingle();
  if (error) console.error('Error cargando followup_settings:', error.message);
  const s = data ?? { silence_enabled: false, silence_days: 1, automation_id: null, resumen_whatsapp: false };
  fillCitasSettings(data);
  followupToggle.checked = s.silence_enabled;
  followupResumenWa.checked = Boolean(s.resumen_whatsapp);
  if (![...followupDays.options].some((o) => o.value === String(s.silence_days))) {
    followupDays.insertAdjacentHTML('beforeend', `<option value="${s.silence_days}">${s.silence_days} días</option>`);
  }
  followupDays.value = String(s.silence_days);
  followupAutomation.innerHTML =
    '<option value="">— Elige una cadencia —</option>' +
    state.automations
      .map((a) => `<option value="${a.id}">${escapeHtml(a.name)}${a.status === 'activa' ? '' : ` (${escapeHtml(a.status || 'borrador')})`}</option>`)
      .join('');
  followupAutomation.value = s.automation_id ?? '';
  followupStatus.textContent = '';
  followupStatus.className = 'settings-status';
  renderFollowupHint();
}

[followupToggle, followupDays, followupAutomation].forEach((el) => el?.addEventListener('change', renderFollowupHint));

followupSaveBtn?.addEventListener('click', async () => {
  const automationId = followupAutomation.value || null;
  if (followupToggle.checked && !automationId) {
    followupStatus.textContent = 'Elige la cadencia antes de activarlo.';
    followupStatus.className = 'settings-status err';
    return;
  }
  followupStatus.textContent = 'Guardando…';
  followupStatus.className = 'settings-status';
  const { error } = await supabase.from('followup_settings').upsert(
    {
      organization_id: state.me.organization.id,
      silence_enabled: followupToggle.checked,
      silence_days: Number(followupDays.value) || 1,
      automation_id: automationId,
      resumen_whatsapp: followupResumenWa.checked,
    },
    { onConflict: 'organization_id' }
  );
  if (error) {
    followupStatus.textContent = `Error: ${error.message}`;
    followupStatus.className = 'settings-status err';
    return;
  }
  followupStatus.textContent = 'Guardado ✓';
  followupStatus.className = 'settings-status ok';
});

function renderAutomationsList() {
  if (!state.automations.length) {
    automationsListEl.innerHTML = `
      <div class="products-empty">
        <div class="products-empty-icon">🚀</div>
        <p style="margin:0;">Crea tu primera automatización: di "webinar el domingo" y la IA te propone el plan.</p>
      </div>`;
    return;
  }

  const TEMP_LABELS = { CALIFICADO: 'Calientes', TIBIO: 'Tibios', FRIO: 'Fríos' };
  const ETAPA_LABELS = { por_depositar: 'Por depositar', venta: 'Venta', perdido: 'Perdido' };

  automationsListEl.innerHTML = state.automations
    .map((a) => {
      const steps = Array.isArray(a.steps) ? a.steps : [];
      const temps = (a.audience_temperaturas ?? []).map((t) => TEMP_LABELS[t] ?? t);
      const etapas = (a.audience_etapas ?? []).map((e) => ETAPA_LABELS[e] ?? e);
      const audienceBits = [...temps, ...etapas];
      const audienceLine = audienceBits.length ? `<p class="automation-card-steps">👥 ${audienceBits.join(', ')}</p>` : '';
      return `
        <div class="product-card" data-id="${a.id}">
          <div class="automation-card-top">
            <span class="product-card-name">${escapeHtml(a.name)}</span>
            <button type="button" class="btn-icon product-card-delete" data-delete-automation="${a.id}" title="Eliminar" aria-label="Eliminar">🗑</button>
          </div>
          <span class="automation-card-badge${a.status === 'activa' ? ' is-active' : ''}">${escapeHtml(a.status || 'borrador')}</span>
          <p class="automation-card-steps">${steps.length} paso${steps.length === 1 ? '' : 's'}${a.ignore_exit_on_conversion ? ' · ignora salida por conversión' : ''}</p>
          ${audienceLine}
        </div>`;
    })
    .join('');
}

automationsListEl?.addEventListener('click', async (ev) => {
  const delBtn = ev.target.closest('[data-delete-automation]');
  if (!delBtn) return;
  const id = delBtn.dataset.deleteAutomation;
  if (!await confirmDialog('¿Eliminar esta automatización?')) return;
  const { error } = await supabase.from('automations').delete().eq('id', id);
  if (error) {
    notify(`Error al eliminar: ${error.message}`);
    return;
  }
  state.automations = state.automations.filter((a) => a.id !== id);
  renderAutomationsList();
  loadFollowupSettings(); // si era la cadencia del seguimiento, quedó sin cadencia
});

// Paso 1: elegir plantilla ------------------------------------------------

function openAutomationTemplatePicker() {
  automationTemplateListEl.innerHTML = Object.entries(AUTOMATION_TEMPLATES)
    .map(
      ([key, t]) => `
      <button type="button" class="automation-template-option" data-template-key="${key}">
        <span class="automation-template-option-text">
          <span class="automation-template-option-title">${escapeHtml(t.label)}</span>
          <span class="automation-template-option-desc">${escapeHtml(t.description)}</span>
        </span>
        <span class="automation-template-option-chevron">›</span>
      </button>`
    )
    .join('');
  automationTemplateOverlay.hidden = false;
}
function closeAutomationTemplatePicker() {
  automationTemplateOverlay.hidden = true;
}
automationNewBtn?.addEventListener('click', openAutomationTemplatePicker);
document.getElementById('automation-template-modal-close')?.addEventListener('click', closeAutomationTemplatePicker);
automationTemplateOverlay?.addEventListener('click', (ev) => {
  if (ev.target === automationTemplateOverlay) closeAutomationTemplatePicker();
});

automationTemplateListEl?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-template-key]');
  if (!btn) return;
  closeAutomationTemplatePicker();
  openAutomationEditor(btn.dataset.templateKey);
});
automationScratchBtn?.addEventListener('click', () => {
  closeAutomationTemplatePicker();
  openAutomationEditor(null);
});

// Paso 2: ajustar el plan día a día ---------------------------------------

function automationStepRowHtml(step) {
  const { day = 1, title = '', hour = 10, message = '' } = step;
  return `
    <div class="automation-step">
      <div class="automation-step-top">
        <label class="automation-step-day">
          Día
          <input type="number" min="1" class="as-day" value="${day}" />
        </label>
        <input type="text" class="automation-step-title" placeholder="Título del paso" value="${escapeHtml(title)}" />
        <label class="automation-step-hour">
          🕐 <input type="number" min="0" max="23" class="as-hour" value="${hour}" /> h
        </label>
        <button type="button" class="btn-icon automation-step-remove" aria-label="Eliminar paso">✕</button>
      </div>
      <textarea class="automation-step-message" rows="2" placeholder="Mensaje…">${escapeHtml(message)}</textarea>
    </div>`;
}

function addAutomationStepRow(step) {
  automationStepsListEl.insertAdjacentHTML('beforeend', automationStepRowHtml(step));
}

automationStepsListEl?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('.automation-step-remove');
  if (!btn) return;
  btn.closest('.automation-step')?.remove();
});
automationAddStepBtn?.addEventListener('click', () => {
  const rows = automationStepsListEl.querySelectorAll('.as-day');
  const lastDay = rows.length ? Number(rows[rows.length - 1].value) || 1 : 0;
  addAutomationStepRow({ day: lastDay + 1, title: '', hour: 10, message: '' });
});

function openAutomationEditor(templateKey) {
  state.automationTemplateKey = templateKey;
  const template = templateKey ? AUTOMATION_TEMPLATES[templateKey] : null;

  automationEditorForm.reset();
  automationEditorStatus.textContent = '';
  automationEditorStatus.className = 'settings-status';
  automationNameInput.value = template?.label ?? '';
  automationStepsListEl.innerHTML = '';
  (template?.steps ?? [{ day: 1, title: '', hour: 10, message: '' }]).forEach(addAutomationStepRow);

  automationEditorOverlay.hidden = false;
}
function closeAutomationEditor() {
  automationEditorOverlay.hidden = true;
}
document.getElementById('automation-editor-modal-close')?.addEventListener('click', closeAutomationEditor);
automationEditorOverlay?.addEventListener('click', (ev) => {
  if (ev.target === automationEditorOverlay) closeAutomationEditor();
});
automationBackBtn?.addEventListener('click', () => {
  closeAutomationEditor();
  openAutomationTemplatePicker();
});

function collectAutomationEditorData() {
  const name = automationNameInput.value.trim();
  if (!name) {
    automationEditorStatus.textContent = 'El nombre del evento/objetivo es obligatorio.';
    automationEditorStatus.className = 'settings-status err';
    return null;
  }

  const steps = Array.from(automationStepsListEl.querySelectorAll('.automation-step')).map((row) => ({
    day: Math.max(1, Number(row.querySelector('.as-day').value) || 1),
    title: row.querySelector('.automation-step-title').value.trim(),
    hour: Math.min(23, Math.max(0, Number(row.querySelector('.as-hour').value) || 0)),
    message: row.querySelector('.automation-step-message').value.trim(),
  }));

  if (!steps.length) {
    automationEditorStatus.textContent = 'Agrega al menos un paso.';
    automationEditorStatus.className = 'settings-status err';
    return null;
  }

  return {
    name,
    template: state.automationTemplateKey,
    ignore_exit_on_conversion: automationIgnoreExitInput.checked,
    steps,
  };
}

function goToAudienceStep(ev) {
  ev.preventDefault();
  const data = collectAutomationEditorData();
  if (!data) return;
  state.automationPending = data;
  closeAutomationEditor();
  openAudienceStep();
}
automationEditorForm?.addEventListener('submit', goToAudienceStep);

async function saveAutomationDraftFromEditor() {
  const data = collectAutomationEditorData();
  if (!data) return;

  automationEditorStatus.textContent = 'Guardando borrador…';
  automationEditorStatus.className = 'settings-status';

  const { error } = await supabase.from('automations').insert({
    ...data,
    status: 'borrador',
    audience_temperaturas: [],
    audience_etapas: [],
    audience_score_min: null,
    audience_score_max: null,
  });

  if (error) {
    automationEditorStatus.textContent = `Error: ${error.message}`;
    automationEditorStatus.className = 'settings-status err';
    return;
  }

  automationEditorStatus.textContent = 'Guardado como borrador ✓';
  automationEditorStatus.className = 'settings-status ok';
  await loadAutomations();
  setTimeout(closeAutomationEditor, 500);
}
document.getElementById('automation-editor-save-draft-btn')?.addEventListener('click', saveAutomationDraftFromEditor);

// Paso 3: aprobar la audiencia --------------------------------------------

function openAudienceStep() {
  audienceTempChipsEl.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-active', c.dataset.temp === 'CALIFICADO'));
  audienceEtapaChipsEl.querySelectorAll('.chip').forEach((c) => c.classList.remove('is-active'));
  audienceScoreMinInput.value = '';
  audienceScoreMaxInput.value = '';
  audiencePreviewResult.textContent = '';
  automationAudienceStatus.textContent = '';
  automationAudienceStatus.className = 'settings-status';
  automationAudienceOverlay.hidden = false;
}
function closeAudienceStep() {
  automationAudienceOverlay.hidden = true;
  state.automationPending = null;
}
document.getElementById('automation-audience-modal-close')?.addEventListener('click', closeAudienceStep);
automationAudienceOverlay?.addEventListener('click', (ev) => {
  if (ev.target === automationAudienceOverlay) closeAudienceStep();
});

audienceTempChipsEl?.addEventListener('click', (ev) => {
  const chip = ev.target.closest('.chip');
  if (!chip) return;
  chip.classList.toggle('is-active');
});
audienceEtapaChipsEl?.addEventListener('click', (ev) => {
  const chip = ev.target.closest('.chip');
  if (!chip) return;
  chip.classList.toggle('is-active');
});

function selectedAudienceTemps() {
  return Array.from(audienceTempChipsEl.querySelectorAll('.chip.is-active')).map((c) => c.dataset.temp);
}
function selectedAudienceEtapas() {
  return Array.from(audienceEtapaChipsEl.querySelectorAll('.chip.is-active')).map((c) => c.dataset.etapa);
}

// PostgREST or() con un grupo and() anidado: el rango de score solo aplica a
// la rama de temperatura (label) — las etapas post-conversión no manejan score.
function buildAudienceOrFilter(temps, etapas, min, max) {
  const parts = [];
  if (temps.length) {
    const scoreClauses = [];
    if (min !== null) scoreClauses.push(`score.gte.${min}`);
    if (max !== null) scoreClauses.push(`score.lte.${max}`);
    const labelClause = `label.in.(${temps.join(',')})`;
    parts.push(scoreClauses.length ? `and(${labelClause},${scoreClauses.join(',')})` : labelClause);
  }
  if (etapas.length) {
    parts.push(`etapa.in.(${etapas.join(',')})`);
  }
  return parts.join(',');
}

async function previewAudience() {
  const temps = selectedAudienceTemps();
  const etapas = selectedAudienceEtapas();
  const min = audienceScoreMinInput.value === '' ? null : Number(audienceScoreMinInput.value);
  const max = audienceScoreMaxInput.value === '' ? null : Number(audienceScoreMaxInput.value);

  if (!temps.length && !etapas.length) {
    audiencePreviewResult.textContent = 'Selecciona al menos una temperatura o etapa.';
    return;
  }

  audiencePreviewResult.textContent = 'Calculando…';
  const orFilter = buildAudienceOrFilter(temps, etapas, min, max);
  const { count, error } = await supabase.from('prospects').select('id', { count: 'exact', head: true }).or(orFilter);

  if (error) {
    audiencePreviewResult.textContent = `Error: ${error.message}`;
    return;
  }
  audiencePreviewResult.textContent = `👥 ${count ?? 0} lead${count === 1 ? '' : 's'} coinciden con estos criterios.`;
}
audiencePreviewBtn?.addEventListener('click', previewAudience);

async function saveAutomation(status) {
  if (!state.automationPending) return;

  automationAudienceStatus.textContent = status === 'activa' ? 'Activando…' : 'Guardando…';
  automationAudienceStatus.className = 'settings-status';

  const min = audienceScoreMinInput.value === '' ? null : Number(audienceScoreMinInput.value);
  const max = audienceScoreMaxInput.value === '' ? null : Number(audienceScoreMaxInput.value);

  const { error } = await supabase.from('automations').insert({
    ...state.automationPending,
    status,
    audience_temperaturas: selectedAudienceTemps(),
    audience_etapas: selectedAudienceEtapas(),
    audience_score_min: min,
    audience_score_max: max,
  });

  if (error) {
    automationAudienceStatus.textContent = `Error: ${error.message}`;
    automationAudienceStatus.className = 'settings-status err';
    return;
  }

  automationAudienceStatus.textContent = status === 'activa' ? 'Automatización activada ✓' : 'Guardada como borrador ✓';
  automationAudienceStatus.className = 'settings-status ok';
  state.automationPending = null;
  await loadAutomations();
  setTimeout(() => (automationAudienceOverlay.hidden = true), 600);
}
automationSaveDraftBtn?.addEventListener('click', () => saveAutomation('borrador'));
automationActivateBtn?.addEventListener('click', () => saveAutomation('activa'));

// ── Disponibilidad del equipo ────────────────────────────────────────────────
// El estado por vendedor es real (se cambia acá mismo y queda loggeado en
// agent_status_log para las métricas de tiempo). Lo que NO está construido
// todavía son los dos motores automáticos: repartir leads solos
// ("Asignación inteligente") y enviar el WhatsApp de "Alerta de respuesta" —
// ambas pantallas de Config solo guardan su configuración por ahora.

const fmtRelativeTime = (iso) => {
  if (!iso) return '';
  const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'Justo ahora';
  if (mins < 60) return `Hace ${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Hace ${hours} h`;
  return `Hace ${Math.floor(hours / 24)} d`;
};

function closeAllAvailDropdowns(except) {
  document.querySelectorAll('#view-disponibilidad .filter-panel, #view-disponibilidad .avail-status-panel').forEach((p) => {
    if (p !== except) p.hidden = true;
  });
}
document.addEventListener('click', (ev) => {
  if (!ev.target.closest('#view-disponibilidad .filter-dropdown, #view-disponibilidad .avail-status-dropdown')) {
    closeAllAvailDropdowns();
  }
});

function setAvailTab(tab) {
  state.availTab = tab;
  availTabsEl.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-active', c.dataset.availTab === tab));
  Object.entries(availPanels).forEach(([key, el]) => (el.hidden = key !== tab));
}
availTabsEl?.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('.chip[data-avail-tab]');
  if (!btn) return;
  setAvailTab(btn.dataset.availTab);
  if (btn.dataset.availTab === 'kpis') await loadAvailKpis();
  else if (btn.dataset.availTab === 'config') await loadAvailConfig();
  else if (btn.dataset.availTab === 'cola') await loadAvailCola();
});

async function loadAvailability() {
  await loadAgents();
  renderAvailTiempoReal();
  await loadAvailCola();
  setAvailTab(state.availTab);
  if (state.availTab === 'kpis') await loadAvailKpis();
  else if (state.availTab === 'config') await loadAvailConfig();
}

// Tab: Tiempo real -----------------------------------------------------------

function renderAvailTiempoReal() {
  const counts = Object.fromEntries(AGENT_STATUS_ORDER.map((s) => [s, 0]));
  state.agents.forEach((a) => (counts[a.status] = (counts[a.status] ?? 0) + 1));

  availStatusKpisEl.innerHTML = AGENT_STATUS_ORDER.map((s) => {
    const meta = AGENT_STATUS_META[s];
    return `
      <div class="avail-status-kpi">
        <div class="avail-status-kpi-top">
          <span class="avail-status-kpi-dot" style="background:var(--${meta.color})"></span>
          <span class="avail-status-kpi-value">${counts[s]}</span>
        </div>
        <span class="avail-status-kpi-label">${escapeHtml(meta.label)}</span>
      </div>`;
  }).join('');

  if (!state.agents.length) {
    availAgentCardsEl.innerHTML = '<p class="muted">No hay vendedores creados todavía. Créalos desde Canales → Crear vendedor.</p>';
    return;
  }

  availAgentCardsEl.innerHTML = state.agents
    .map((a) => {
      const meta = AGENT_STATUS_META[a.status] ?? AGENT_STATUS_META.fuera_de_atencion;
      return `
        <div class="product-card avail-agent-card" data-agent-id="${a.id}">
          <div class="avail-agent-card-top">
            <div class="avail-agent-identity">
              <span class="avatar" style="background:${colorFor(a.id)}">${initials(a.name)}</span>
              <span class="product-card-name">${escapeHtml(a.name)}</span>
            </div>
          </div>
          <div class="avail-status-dropdown">
            <button type="button" class="avail-status-trigger" data-agent-id="${a.id}">${meta.icon} ${escapeHtml(meta.label)} ▾</button>
            <div class="avail-status-panel" data-agent-id="${a.id}" hidden>
              ${AGENT_STATUS_ORDER.map(
                (s) =>
                  `<button type="button" class="avail-status-option" data-agent-id="${a.id}" data-status="${s}">${AGENT_STATUS_META[s].icon} ${escapeHtml(AGENT_STATUS_META[s].label)}</button>`
              ).join('')}
            </div>
          </div>
          <span class="avail-agent-updated">${fmtRelativeTime(a.status_updated_at)}</span>
        </div>`;
    })
    .join('');
}

availAgentCardsEl?.addEventListener('click', async (ev) => {
  const trigger = ev.target.closest('.avail-status-trigger');
  if (trigger) {
    const panel = availAgentCardsEl.querySelector(`.avail-status-panel[data-agent-id="${trigger.dataset.agentId}"]`);
    const willOpen = panel.hidden;
    closeAllAvailDropdowns();
    panel.hidden = !willOpen;
    return;
  }
  const option = ev.target.closest('.avail-status-option');
  if (option) {
    closeAllAvailDropdowns();
    await setAgentStatus(option.dataset.agentId, option.dataset.status);
  }
});

async function setAgentStatus(agentId, status) {
  const now = new Date().toISOString();
  await supabase.from('agent_status_log').update({ ended_at: now }).eq('agent_id', agentId).is('ended_at', null);
  const { error: logError } = await supabase.from('agent_status_log').insert({ agent_id: agentId, status, started_at: now });
  const { error } = await supabase.from('agents').update({ status, status_updated_at: now }).eq('id', agentId);
  if (logError || error) {
    notify(`Error al cambiar estado: ${(error || logError).message}`);
    return;
  }
  const agent = state.agents.find((a) => a.id === agentId);
  if (agent) {
    agent.status = status;
    agent.status_updated_at = now;
  }
  renderAvailTiempoReal();
  if (state.availTab === 'config') renderAvailPriorityTable();
}

// Tab: Cola de emergencia -----------------------------------------------------

async function loadAvailCola() {
  const { data, error } = await supabase
    .from('prospect_inbox')
    .select('id, nombre, phone, created_at, effective_agent_id')
    .is('effective_agent_id', null)
    .order('created_at', { ascending: true });

  state.availColaRows = error ? [] : data ?? [];
  if (error) console.error('Error cargando cola de emergencia:', error.message);

  const count = state.availColaRows.length;
  availQueueBadge.hidden = count === 0;
  availQueueCount.textContent = count;
  availQueueWord.textContent = count === 1 ? 'lead' : 'leads';
  availTabColaBadge.hidden = count === 0;
  availTabColaBadge.textContent = count;

  renderAvailCola();
}

function renderAvailCola() {
  const rows = state.availColaRows;
  if (!rows.length) {
    availColaBanner.hidden = true;
    availColaListEl.innerHTML = '<p class="muted">No hay leads esperando asignación manual 🎉</p>';
    return;
  }
  availColaBanner.hidden = false;
  availColaBanner.textContent = `⚠️ ${rows.length} lead${rows.length === 1 ? '' : 's'} esperando asignación manual`;
  availColaListEl.innerHTML = rows
    .map((p) => {
      const waitMin = Math.max(0, Math.round((Date.now() - new Date(p.created_at).getTime()) / 60000));
      return `
        <div class="avail-cola-row" data-id="${p.id}">
          <span class="avail-cola-icon">⚠️</span>
          <div class="avail-cola-info">
            <div class="avail-cola-name">${escapeHtml(p.nombre || 'Sin nombre')}</div>
            <div class="avail-cola-phone">${escapeHtml(p.phone)}</div>
          </div>
          <span class="avail-cola-wait">Esperando ${waitMin} min</span>
          <button type="button" class="btn btn-primary" data-assign-prospect="${p.id}">🤝 Asignar</button>
        </div>`;
    })
    .join('');
}

availColaListEl?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-assign-prospect]');
  if (!btn) return;
  const row = state.availColaRows.find((p) => p.id === btn.dataset.assignProspect);
  state.availAssigningProspectId = btn.dataset.assignProspect;
  availAssignLeadName.textContent = row ? `Asignando a: ${row.nombre || row.phone}` : '';
  availAssignSelect.innerHTML = state.agents.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
  availAssignStatus.textContent = '';
  availAssignStatus.className = 'settings-status';
  availAssignOverlay.hidden = false;
});
document.getElementById('avail-assign-modal-close')?.addEventListener('click', () => (availAssignOverlay.hidden = true));
availAssignOverlay?.addEventListener('click', (ev) => {
  if (ev.target === availAssignOverlay) availAssignOverlay.hidden = true;
});
availAssignConfirmBtn?.addEventListener('click', async () => {
  const prospectId = state.availAssigningProspectId;
  const agentId = availAssignSelect.value;
  if (!prospectId || !agentId) return;
  availAssignStatus.textContent = 'Asignando…';
  availAssignStatus.className = 'settings-status';
  const { error } = await supabase.from('prospects').update({ handled_by_agent_id: agentId }).eq('id', prospectId);
  if (error) {
    availAssignStatus.textContent = `Error: ${error.message}`;
    availAssignStatus.className = 'settings-status err';
    return;
  }
  availAssignStatus.textContent = 'Lead asignado ✓';
  availAssignStatus.className = 'settings-status ok';
  await loadAvailCola();
  setTimeout(() => (availAssignOverlay.hidden = true), 500);
});

// Tab: KPIs --------------------------------------------------------------------

availRangeTrigger?.addEventListener('click', () => {
  const willOpen = availRangePanel.hidden;
  closeAllAvailDropdowns();
  availRangePanel.hidden = !willOpen;
});
availRangePanel?.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('.avail-range-option');
  if (!btn) return;
  state.availRangeDays = Number(btn.dataset.days);
  availRangeLabel.textContent = btn.textContent;
  availRangePanel.hidden = true;
  await loadAvailKpis();
});

function availKpiCard(icon, label, value) {
  return `
    <div class="avail-kpi-card">
      <div class="avail-kpi-card-label">${icon} ${escapeHtml(label)}</div>
      <div class="avail-kpi-card-value">${escapeHtml(value)}</div>
    </div>`;
}

async function loadAvailKpis() {
  availAgentCountEl.textContent = state.agents.length;
  const rangeEnd = new Date();
  const rangeStart = new Date(rangeEnd.getTime() - state.availRangeDays * 86400000);

  const [{ data: logs, error: logsError }, { data: inboxRows, error: inboxError }] = await Promise.all([
    supabase
      .from('agent_status_log')
      .select('agent_id, status, started_at, ended_at')
      .lt('started_at', rangeEnd.toISOString())
      .or(`ended_at.is.null,ended_at.gte.${rangeStart.toISOString()}`),
    supabase
      .from('prospect_inbox')
      .select('id, effective_agent_id, created_at')
      .gte('created_at', rangeStart.toISOString())
      .lte('created_at', rangeEnd.toISOString()),
  ]);
  if (logsError) console.error('Error cargando agent_status_log:', logsError.message);
  if (inboxError) console.error('Error cargando leads del rango:', inboxError.message);

  const perAgentTime = {};
  const totals = Object.fromEntries(AGENT_STATUS_ORDER.map((s) => [s, 0]));
  (logs ?? []).forEach((log) => {
    const start = Math.max(new Date(log.started_at).getTime(), rangeStart.getTime());
    const end = Math.min(log.ended_at ? new Date(log.ended_at).getTime() : Date.now(), rangeEnd.getTime());
    if (end <= start) return;
    const minutes = (end - start) / 60000;
    totals[log.status] = (totals[log.status] ?? 0) + minutes;
    perAgentTime[log.agent_id] = perAgentTime[log.agent_id] ?? Object.fromEntries(AGENT_STATUS_ORDER.map((s) => [s, 0]));
    perAgentTime[log.agent_id][log.status] += minutes;
  });

  const perAgentLeads = {};
  (inboxRows ?? []).forEach((r) => {
    if (!r.effective_agent_id) return;
    perAgentLeads[r.effective_agent_id] = (perAgentLeads[r.effective_agent_id] ?? 0) + 1;
  });

  const fmtMin = (m) => `${Math.round(m)} min`;

  availKpiGridEl.innerHTML = [
    availKpiCard('⚡', 'Tiempo listo', fmtMin(totals.listo)),
    availKpiCard('🎧', 'Tiempo atendiendo', fmtMin(totals.atendiendo)),
    availKpiCard('☕', 'Tiempo en pausa', fmtMin(totals.pausa)),
    availKpiCard('🌙', 'Tiempo fuera', fmtMin(totals.fuera_de_atencion)),
    availKpiCard('⛔', 'Tiempo inactivo', fmtMin(totals.inactivo_sistema)),
    availKpiCard('👥', 'Leads ingresados', String((inboxRows ?? []).length)),
    availKpiCard('🤖', 'Ofrecidos por IA', '0'),
    availKpiCard('✅', 'Leads aceptados', '0'),
    availKpiCard('❌', 'Leads rechazados', '0'),
    availKpiCard('🔄', 'Leads reasignados', '0'),
    availKpiCard('⏱', 'Tiempo promedio de respuesta', '—'),
    availKpiCard('📞', 'Tasa de contacto', '—'),
    availKpiCard('📈', 'Tasa de conversión', '—'),
    availKpiCard('📊', 'Disponibilidad productiva', '—'),
  ].join('');

  availDetailTbody.innerHTML =
    state.agents
      .map((a) => {
        const t = perAgentTime[a.id] ?? Object.fromEntries(AGENT_STATUS_ORDER.map((s) => [s, 0]));
        return `
          <tr>
            <td>${escapeHtml(a.name)}</td>
            <td>${fmtMin(t.listo)}</td>
            <td>${fmtMin(t.atendiendo)}</td>
            <td>${perAgentLeads[a.id] ?? 0}</td>
            <td>0</td>
            <td>0</td>
            <td>—</td>
            <td>—</td>
          </tr>`;
      })
      .join('') || `<tr class="empty-row"><td colspan="8">No hay vendedores creados todavía.</td></tr>`;
}

// Tab: Config ------------------------------------------------------------------

function renderAvailPriorityTable() {
  availPriorityTbody.innerHTML =
    state.agents
      .map((a) => {
        const meta = AGENT_STATUS_META[a.status] ?? AGENT_STATUS_META.fuera_de_atencion;
        return `
          <tr data-agent-id="${a.id}">
            <td>${escapeHtml(a.name)}</td>
            <td><span class="status-pill ${meta.color === 'ok' ? 'is-on' : meta.color === 'off' ? '' : 'is-' + meta.color}">${meta.icon} ${escapeHtml(meta.label)}</span></td>
            <td>
              <span class="avail-priority-stepper">
                <button type="button" data-priority-step="-1" data-agent-id="${a.id}">−</button>
                <span>${a.priority}</span>
                <button type="button" data-priority-step="1" data-agent-id="${a.id}">+</button>
              </span>
            </td>
          </tr>`;
      })
      .join('') || `<tr class="empty-row"><td colspan="3">No hay vendedores creados todavía.</td></tr>`;
}
availPriorityTbody?.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-priority-step]');
  if (!btn) return;
  const agent = state.agents.find((a) => a.id === btn.dataset.agentId);
  if (!agent) return;
  const next = Math.min(10, Math.max(1, agent.priority + Number(btn.dataset.priorityStep)));
  if (next === agent.priority) return;
  agent.priority = next;
  renderAvailPriorityTable();
  const { error } = await supabase.from('agents').update({ priority: next }).eq('id', agent.id);
  if (error) console.error('Error guardando prioridad:', error.message);
});

function updateAlertPillAndHint() {
  const on = availAlertToggle.checked;
  availAlertPill.textContent = on ? 'Activa' : 'Inactiva';
  availAlertPill.classList.toggle('is-on', on);
  availAlertHint.hidden = on;
}
availAlertToggle?.addEventListener('change', updateAlertPillAndHint);

function renderAvailPhoneList() {
  availPhoneListEl.innerHTML =
    state.availAlertPhones
      .map((phone) => `<span class="avail-phone-chip">${escapeHtml(phone)}<button type="button" data-remove-phone="${escapeHtml(phone)}" aria-label="Quitar">✕</button></span>`)
      .join('') || '<p class="muted" style="margin:0;">Sin números agregados.</p>';
}
availPhoneAddBtn?.addEventListener('click', () => {
  const digits = availPhoneInput.value.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) {
    notify('El número debe tener entre 8 y 15 dígitos, incluyendo el código de país.');
    return;
  }
  if (!state.availAlertPhones.includes(digits)) state.availAlertPhones.push(digits);
  availPhoneInput.value = '';
  renderAvailPhoneList();
});
availPhoneListEl?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-remove-phone]');
  if (!btn) return;
  state.availAlertPhones = state.availAlertPhones.filter((p) => p !== btn.dataset.removePhone);
  renderAvailPhoneList();
});

function updateEtapasTriggerLabel() {
  const labels = state.availAlertEtapas.map((k) => availEtapaMeta()[k]).filter(Boolean);
  availEtapasTrigger.innerHTML = `${labels.length ? escapeHtml(labels.join(', ')) : 'Seleccionar etapas…'} <span class="filter-caret">▾</span>`;
}
function renderAvailEtapasList() {
  availEtapasListEl.innerHTML = Object.entries(availEtapaMeta())
    .map(
      ([key, label]) =>
        `<label class="filter-option"><input type="checkbox" value="${key}" ${state.availAlertEtapas.includes(key) ? 'checked' : ''} /> ${escapeHtml(label)}</label>`
    )
    .join('');
  updateEtapasTriggerLabel();
}
availEtapasTrigger?.addEventListener('click', () => {
  const willOpen = availEtapasPanel.hidden;
  closeAllAvailDropdowns();
  availEtapasPanel.hidden = !willOpen;
});
availEtapasListEl?.addEventListener('change', (ev) => {
  const cb = ev.target.closest('input[type="checkbox"]');
  if (!cb) return;
  if (cb.checked) {
    if (!state.availAlertEtapas.includes(cb.value)) state.availAlertEtapas.push(cb.value);
  } else {
    state.availAlertEtapas = state.availAlertEtapas.filter((v) => v !== cb.value);
  }
  updateEtapasTriggerLabel();
  renderAvailPreview();
});

function syncMinutesChips(value) {
  availMinutesChipsEl.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-active', Number(c.dataset.minutes) === Number(value)));
}
availMinutesChipsEl?.addEventListener('click', (ev) => {
  const chip = ev.target.closest('.chip[data-minutes]');
  if (!chip) return;
  availMinutesInput.value = chip.dataset.minutes;
  syncMinutesChips(chip.dataset.minutes);
  renderAvailPreview();
});
availMinutesInput?.addEventListener('input', () => {
  syncMinutesChips(availMinutesInput.value);
  renderAvailPreview();
});

function renderAvailPreview() {
  if (state.availAlertEtapas.length) {
    const labels = state.availAlertEtapas.map((k) => availEtapaMeta()[k]).filter(Boolean).join(', ');
    availPreviewEtapa.textContent = `🔔 Juan Pérez entró a la etapa "${labels}" en el canal ventas-wsp (vendedor: Karin Goicochea).`;
  } else {
    availPreviewEtapa.textContent = 'Selecciona al menos una etapa para ver el aviso que se enviará cuando un lead llegue a ella.';
  }
  const minutes = Math.min(1440, Math.max(1, Number(availMinutesInput.value) || 15));
  availPreviewTimeout.textContent = `⚠️ Lead sin responder: Juan Pérez en el canal ventas-wsp lleva ${minutes} min sin respuesta.`;
  availPreviewTimeoutNote.textContent = `Se enviará cuando un lead supere ${minutes} min sin respuesta.`;
}

async function loadAvailConfig() {
  const { data, error } = await supabase.from('availability_settings').select('*').eq('organization_id', state.me.organization.id).maybeSingle();
  if (error) console.error('Error cargando availability_settings:', error.message);

  state.availSettings = data ?? {
    smart_assignment_enabled: false,
    alert_enabled: false,
    alert_phones: [],
    alert_etapas: [],
    alert_minutes: 15,
  };
  state.availAlertPhones = [...(state.availSettings.alert_phones ?? [])];
  state.availAlertEtapas = [...(state.availSettings.alert_etapas ?? [])];

  availModeRadios.forEach((r) => {
    r.checked = (r.value === 'equipo') === Boolean(state.availSettings.smart_assignment_enabled);
    r.disabled = !state.me.isAdmin;
  });
  availModeStatus.textContent = state.me.isAdmin ? '' : 'Solo el administrador de la empresa puede cambiar esta opción.';
  availAlertToggle.checked = state.availSettings.alert_enabled;
  updateAlertPillAndHint();
  renderAvailPhoneList();
  renderAvailEtapasList();
  availMinutesInput.value = state.availSettings.alert_minutes;
  syncMinutesChips(state.availSettings.alert_minutes);
  renderAvailPreview();
  renderAvailPriorityTable();

  availConfigStatus.textContent = '';
  availConfigStatus.className = 'settings-status';
}

availModeRadios.forEach((radio) =>
  radio.addEventListener('change', async () => {
    if (!radio.checked) return;
    availModeStatus.textContent = 'Guardando…';
    const { error } = await supabase
      .from('availability_settings')
      .update({ smart_assignment_enabled: radio.value === 'equipo' })
      .eq('organization_id', state.me.organization.id);
    if (error) {
      availModeStatus.textContent = `Error al guardar: ${error.message}`;
      loadAvailConfig();
      return;
    }
    state.availSettings.smart_assignment_enabled = radio.value === 'equipo';
    availModeStatus.textContent = 'Guardado ✓ Aplica a los leads que lleguen desde ahora.';
  })
);

availConfigSaveBtn?.addEventListener('click', async () => {
  const minutes = Math.min(1440, Math.max(1, Number(availMinutesInput.value) || 15));
  availConfigStatus.textContent = 'Guardando…';
  availConfigStatus.className = 'settings-status';
  const { error } = await supabase
    .from('availability_settings')
    .update({
      alert_enabled: availAlertToggle.checked,
      alert_phones: state.availAlertPhones,
      alert_etapas: state.availAlertEtapas,
      alert_minutes: minutes,
    })
    .eq('organization_id', state.me.organization.id);
  if (error) {
    availConfigStatus.textContent = `Error: ${error.message}`;
    availConfigStatus.className = 'settings-status err';
    return;
  }
  availConfigStatus.textContent = 'Configuración guardada ✓';
  availConfigStatus.className = 'settings-status ok';
});

async function loadProspects() {
  if (!state.vendorId) return;
  const { data, error } = await supabase
    .from('prospects')
    .select('*')
    .eq('vendor_id', state.vendorId)
    .order('updated_at', { ascending: false });
  if (error) {
    console.error('Error cargando prospects:', error.message);
    tbody.innerHTML = `<tr class="empty-row"><td colspan="9">Error cargando prospectos.</td></tr>`;
    return;
  }
  state.prospects = data ?? [];
  renderKpis();
  renderTable();
}

async function loadMessages(prospectId) {
  const { data, error } = await supabase
    .from('messages')
    .select('*')
    .eq('prospect_id', prospectId)
    .order('created_at', { ascending: true });
  if (error) {
    console.error('Error cargando messages:', error.message);
    return [];
  }
  return data ?? [];
}

// ── Bandeja Global / chats por asesor ────────────────────────────────────────

async function loadInbox() {
  let q = supabase.from('prospect_inbox').select('*').order('last_message_at', { ascending: false, nullsFirst: false });
  if (state.inboxVendorLock) q = q.eq('vendor_id', state.inboxVendorLock);

  const { data, error } = await q;
  if (error) {
    console.error('Error cargando inbox:', error.message);
    inboxListEl.innerHTML = '<p class="muted">Error cargando conversaciones.</p>';
    return;
  }
  state.inboxRows = data ?? [];

  renderEtapasFilter();
  renderEtiquetasFilter(inboxEtiquetasSearchInput.value);
  renderInboxList();
  subscribeInbox();
}

function getFilteredInbox() {
  let rows = state.inboxRows;
  const f = state.inboxFilters;

  if (state.inboxVendorLock) {
    rows = rows.filter((r) => r.vendor_id === state.inboxVendorLock);
  } else if (f.canales.size) {
    rows = rows.filter((r) => f.canales.has(r.vendor_id));
  }

  if (f.etapas.size) rows = rows.filter((r) => f.etapas.has(r.etapa));
  if (f.etiquetas.size) rows = rows.filter((r) => (r.etiquetas || []).some((t) => f.etiquetas.has(t)));
  if (f.vendedores.size) {
    rows = rows.filter((r) => f.vendedores.has(r.effective_agent_id || INBOX_UNASSIGNED));
  }

  const { start, end } = state.inboxDateRange;
  if (start || end) {
    rows = rows.filter((r) => {
      const raw = r[state.inboxDateMode];
      if (!raw) return false;
      const d = new Date(raw);
      if (start && d < start) return false;
      if (end && d > end) return false;
      return true;
    });
  }

  if (state.inboxSearch.trim()) {
    const q = state.inboxSearch.trim().toLowerCase();
    rows = rows.filter(
      (r) => (r.nombre || '').toLowerCase().includes(q) || (r.phone || '').includes(q) || (r.last_message || '').toLowerCase().includes(q)
    );
  }
  return rows;
}

// ── Bandeja Global: dropdowns de filtro (canales/etapas/etiquetas/vendedores) ─

function updateFilterBadge(group) {
  const btn = document.querySelector(`.filter-trigger[data-filter="${group}"]`);
  const badge = btn.querySelector('.filter-badge');
  const n = state.inboxFilters[group].size;
  badge.hidden = n === 0;
  badge.textContent = n;
}

function renderCanalesFilter() {
  const listEl = document.getElementById('fp-canales-list');
  listEl.innerHTML =
    state.vendors
      .map(
        (v) => `
      <label class="filter-option">
        <input type="checkbox" data-group="canales" value="${v.id}" ${state.inboxFilters.canales.has(v.id) ? 'checked' : ''} />
        <span>${escapeHtml(v.name)}</span>
      </label>`
      )
      .join('') || '<p class="muted filter-panel-empty">No hay canales disponibles.</p>';
  updateFilterBadge('canales');
}

function renderEtapasFilter() {
  const etapas = [...new Set(state.inboxRows.map((r) => r.etapa).filter(Boolean))].sort();
  state.inboxFilters.etapas = new Set([...state.inboxFilters.etapas].filter((e) => etapas.includes(e)));

  const listEl = document.getElementById('fp-etapas-list');
  listEl.innerHTML =
    etapas
      .map(
        (e) => `
      <label class="filter-option">
        <input type="checkbox" data-group="etapas" value="${escapeHtml(e)}" ${state.inboxFilters.etapas.has(e) ? 'checked' : ''} />
        <span>${escapeHtml(etapaLabel(e))}</span>
      </label>`
      )
      .join('') || '<p class="muted filter-panel-empty">Todavía no hay etapas asignadas.</p>';
  updateFilterBadge('etapas');
}

function renderEtiquetasFilter(query = '') {
  const all = [...new Set(state.inboxRows.flatMap((r) => r.etiquetas || []))].sort();
  state.inboxFilters.etiquetas = new Set([...state.inboxFilters.etiquetas].filter((t) => all.includes(t)));

  const q = query.trim().toLowerCase();
  const filtered = q ? all.filter((t) => t.toLowerCase().includes(q)) : all;

  const listEl = document.getElementById('fp-etiquetas-list');
  listEl.innerHTML =
    filtered
      .map(
        (t) => `
      <label class="filter-option">
        <input type="checkbox" data-group="etiquetas" value="${escapeHtml(t)}" ${state.inboxFilters.etiquetas.has(t) ? 'checked' : ''} />
        <span>${escapeHtml(t)}</span>
      </label>`
      )
      .join('') || '<p class="muted filter-panel-empty">Sin etiquetas todavía.</p>';
  updateFilterBadge('etiquetas');
}

function renderVendedoresFilter() {
  const options = [{ id: INBOX_UNASSIGNED, name: 'Sin asignar' }, ...state.agents];
  const listEl = document.getElementById('fp-vendedores-list');
  listEl.innerHTML = options
    .map(
      (a) => `
    <label class="filter-option">
      <input type="checkbox" data-group="vendedores" value="${a.id}" ${state.inboxFilters.vendedores.has(a.id) ? 'checked' : ''} />
      <span>${escapeHtml(a.name)}</span>
    </label>`
    )
    .join('');
  updateFilterBadge('vendedores');
}

document.getElementById('view-inbox').addEventListener('change', (ev) => {
  const cb = ev.target.closest('input[type="checkbox"][data-group]');
  if (!cb) return;
  const set = state.inboxFilters[cb.dataset.group];
  if (cb.checked) set.add(cb.value);
  else set.delete(cb.value);
  updateFilterBadge(cb.dataset.group);
  renderInboxList();
});
inboxEtiquetasSearchInput.addEventListener('input', () => renderEtiquetasFilter(inboxEtiquetasSearchInput.value));

// ── Bandeja Global: apertura/cierre de dropdowns de filtro ───────────────────

function closeAllFilterPanels(except) {
  document.querySelectorAll('#view-inbox .filter-panel').forEach((p) => {
    if (p !== except) p.hidden = true;
  });
}
document.querySelectorAll('#view-inbox .filter-trigger').forEach((btn) => {
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (btn.disabled) return;
    const panel = btn.parentElement.querySelector('.filter-panel');
    const willOpen = panel.hidden;
    closeAllFilterPanels();
    panel.hidden = !willOpen;
    if (willOpen && btn.dataset.filter === 'fechas') renderCalendars();
  });
});
document.addEventListener('click', (ev) => {
  // Usamos composedPath() en vez de ev.target.closest(): un clic en un día del
  // calendario reemplaza su propio contenedor vía innerHTML de forma síncrona
  // (ver renderCalendars), así que al llegar acá ev.target ya está desprendido
  // del DOM y closest() devolvería null aunque el clic haya sido "adentro".
  const path = ev.composedPath ? ev.composedPath() : [];
  const insideDropdown = path.some((el) => el.classList?.contains('filter-dropdown'));
  if (!insideDropdown) closeAllFilterPanels();
});

// ── Bandeja Global: selector de rango de fechas ──────────────────────────────

const MONTH_NAMES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const WEEKDAY_NAMES = ['lu', 'ma', 'mi', 'ju', 'vi', 'sá', 'do'];

const addMonths = (d, n) => new Date(d.getFullYear(), d.getMonth() + n, 1);
const isSameDay = (a, b) => a && b && a.toDateString() === b.toDateString();

function renderCalendarMonth(monthDate) {
  const year = monthDate.getFullYear();
  const month = monthDate.getMonth();
  const first = new Date(year, month, 1);
  const firstWeekday = (first.getDay() + 6) % 7; // lunes = 0
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayStr = new Date().toDateString();
  const { start, end } = state.calendarPick;

  let cells = '';
  for (let i = 0; i < firstWeekday; i++) cells += '<span class="cal-day cal-day-empty"></span>';
  for (let day = 1; day <= daysInMonth; day++) {
    const d = new Date(year, month, day);
    const classes = ['cal-day'];
    if (d.toDateString() === todayStr) classes.push('is-today');
    if (start && end && d > start && d < end) classes.push('is-in-range');
    if ((start && isSameDay(d, start)) || (end && isSameDay(d, end))) classes.push('is-range-edge');
    cells += `<button type="button" class="${classes.join(' ')}" data-date="${d.getTime()}">${day}</button>`;
  }

  return `
    <div class="calendar">
      <div class="calendar-title">${MONTH_NAMES[month]} ${year}</div>
      <div class="calendar-weekdays">${WEEKDAY_NAMES.map((w) => `<span>${w}</span>`).join('')}</div>
      <div class="calendar-grid">${cells}</div>
    </div>`;
}

function pickCalendarDate(timestamp) {
  const d = new Date(timestamp);
  const p = state.calendarPick;
  if (!p.start || (p.start && p.end)) {
    state.calendarPick = { start: d, end: null };
  } else if (d < p.start) {
    state.calendarPick = { start: d, end: p.start };
  } else {
    state.calendarPick = { start: p.start, end: d };
  }
  renderCalendars();
}

function renderCalendars() {
  const second = addMonths(state.calendarBase, 1);
  inboxFechasCalendarsEl.innerHTML = `
    <button type="button" class="cal-nav cal-nav-prev" id="cal-prev">‹</button>
    ${renderCalendarMonth(state.calendarBase)}
    ${renderCalendarMonth(second)}
    <button type="button" class="cal-nav cal-nav-next" id="cal-next">›</button>
  `;
  document.getElementById('cal-prev').addEventListener('click', () => {
    state.calendarBase = addMonths(state.calendarBase, -1);
    renderCalendars();
  });
  document.getElementById('cal-next').addEventListener('click', () => {
    state.calendarBase = addMonths(state.calendarBase, 1);
    renderCalendars();
  });
  inboxFechasCalendarsEl.querySelectorAll('.cal-day:not(.cal-day-empty)').forEach((btn) => {
    btn.addEventListener('click', () => pickCalendarDate(Number(btn.dataset.date)));
  });
}

function updateFechasTriggerLabel() {
  const { start, end } = state.inboxDateRange;
  if (!start && !end) {
    inboxFechasTrigger.textContent = '📅 Selecciona un rango de fechas';
    return;
  }
  const fmt = (d) => d.toLocaleDateString('es-MX', { day: '2-digit', month: 'short' });
  inboxFechasTrigger.textContent = end && !isSameDay(start, end) ? `📅 ${fmt(start)} – ${fmt(end)}` : `📅 ${fmt(start)}`;
}

document.querySelectorAll('.date-mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.inboxDateMode = btn.dataset.dateMode;
    document.querySelectorAll('.date-mode-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
    renderInboxList();
  });
});
document.getElementById('fp-fechas-apply').addEventListener('click', () => {
  const { start, end } = state.calendarPick;
  const endPick = end ?? start;
  state.inboxDateRange = {
    start: start ? new Date(start.getFullYear(), start.getMonth(), start.getDate(), 0, 0, 0) : null,
    end: endPick ? new Date(endPick.getFullYear(), endPick.getMonth(), endPick.getDate(), 23, 59, 59, 999) : null,
  };
  updateFechasTriggerLabel();
  closeAllFilterPanels();
  renderInboxList();
});
document.getElementById('fp-fechas-clear').addEventListener('click', () => {
  state.calendarPick = { start: null, end: null };
  state.inboxDateRange = { start: null, end: null };
  updateFechasTriggerLabel();
  renderCalendars();
  renderInboxList();
});

function renderInboxList() {
  const base = getFilteredInbox();
  const prestadosCount = base.filter((r) => r.is_prestado).length;
  inboxCountTodos.textContent = base.length;
  inboxCountPrestados.textContent = prestadosCount;

  let rows = state.inboxTab === 'prestados' ? base.filter((r) => r.is_prestado) : base;
  if (state.inboxSortByScore) rows = [...rows].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  if (!rows.length) {
    inboxListEl.innerHTML = '<p class="muted" style="padding:20px;">Sin conversaciones para este filtro.</p>';
    return;
  }

  inboxListEl.innerHTML = rows
    .map((r) => {
      const name = r.nombre || r.phone;
      const preview = r.last_message ? (r.last_message_role === 'assistant' ? `Tú: ${r.last_message}` : r.last_message) : 'Sin mensajes todavía';
      const tags = [
        r.etapa ? `<span class="tag-pill tag-etapa">${escapeHtml(etapaLabel(r.etapa))}</span>` : '',
        `<span class="tag-pill tag-${r.estado_conversacion}">${escapeHtml(r.estado_conversacion)}</span>`,
        r.is_prestado ? `<span class="tag-pill tag-prestado">Prestado</span>` : '',
      ].join('');

      return `
      <div class="inbox-row" data-id="${r.id}">
        <div class="avatar" style="background:${colorFor(r.vendor_id)}">${initials(name)}</div>
        <div class="inbox-row-main">
          <div class="inbox-row-top"><span class="inbox-row-name">${escapeHtml(name)}</span></div>
          <div class="inbox-row-preview">${escapeHtml(preview)}</div>
          <div class="inbox-row-tags">${tags}</div>
        </div>
        <div class="inbox-row-side">
          <span class="inbox-score">★ ${r.score}</span>
          <span class="inbox-agent">${escapeHtml(r.handled_by_name || r.vendor_name)}</span>
        </div>
      </div>`;
    })
    .join('');
}

function subscribeInbox() {
  if (state.inboxChannel) supabase.removeChannel(state.inboxChannel);
  state.inboxChannel = supabase
    .channel(`inbox-${state.inboxVendorLock ?? 'all'}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'prospects' }, () => loadInbox())
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, () => loadInbox())
    .subscribe();
}

inboxSearchInput.addEventListener('input', () => {
  state.inboxSearch = inboxSearchInput.value;
  renderInboxList();
});
inboxSortBtn.addEventListener('click', () => {
  state.inboxSortByScore = !state.inboxSortByScore;
  inboxSortBtn.classList.toggle('is-active', state.inboxSortByScore);
  renderInboxList();
});
document.querySelector('.inbox-tabs').addEventListener('click', (ev) => {
  const btn = ev.target.closest('.chip');
  if (!btn) return;
  state.inboxTab = btn.dataset.inboxTab;
  document.querySelectorAll('.inbox-tabs .chip').forEach((c) => c.classList.toggle('is-active', c === btn));
  renderInboxList();
});
inboxListEl.addEventListener('click', (ev) => {
  const row = ev.target.closest('.inbox-row');
  if (!row) return;
  const prospect = state.inboxRows.find((r) => r.id === row.dataset.id);
  if (prospect) openDrawer(prospect);
});

// ── Dashboard ────────────────────────────────────────────────────────────────
// No hay tabla de ventas en este CRM: "Etapa" es un campo libre que la Bandeja
// Global ya usa para gestión manual (ver 20260907020000_bandeja_global.sql), así
// que lo reutilizamos como proxy: etapa="venta" = venta cerrada (revenue = suma
// de presupuesto), etapa="por_depositar" = pendiente de depósito.

const ALTO_VALOR_THRESHOLD = 1500000;

const norm = (s) => (s || '').toString().trim().toLowerCase();
const isVenta = (r) => norm(r.etapa) === 'venta';
const isPorDepositar = (r) => norm(r.etapa) === 'por_depositar';

async function loadDashboard() {
  dashPanelEl.innerHTML = '<p class="muted">Cargando dashboard…</p>';
  const { data, error } = await supabase.from('prospect_inbox').select('*');
  if (error) {
    console.error('Error cargando dashboard:', error.message);
    dashPanelEl.innerHTML = '<p class="muted">Error cargando el dashboard.</p>';
    return;
  }
  state.dashboardRows = data ?? [];
  renderDashboardKpis();
  renderDashboardTab();
}

function renderDashboardKpis() {
  const rows = state.dashboardRows;
  const total = rows.length;
  const ventas = rows.filter(isVenta);
  const depositar = rows.filter(isPorDepositar).length;
  const conversion = total ? (ventas.length / total) * 100 : 0;

  dashKpiLeads.textContent = total;
  dashKpiVentas.textContent = ventas.length;
  dashKpiDepositar.textContent = depositar;
  dashKpiConversion.textContent = `${conversion.toFixed(1)}%`;
}

function computeAgentStats(rows) {
  const map = new Map();
  for (const r of rows) {
    const key = r.handled_by_name || 'IA / sin vendedor';
    if (!map.has(key)) {
      map.set(key, { name: key, leads: 0, frio: 0, tibio: 0, calificado: 0, descartado: 0, depositar: 0, ventas: 0, revenue: 0, scoreSum: 0 });
    }
    const a = map.get(key);
    a.leads++;
    a.scoreSum += r.score ?? 0;
    if (r.label === 'FRIO') a.frio++;
    if (r.label === 'TIBIO') a.tibio++;
    if (r.label === 'CALIFICADO') a.calificado++;
    if (r.label === 'DESCARTADO') a.descartado++;
    if (isPorDepositar(r)) a.depositar++;
    if (isVenta(r)) {
      a.ventas++;
      a.revenue += r.presupuesto || 0;
    }
  }
  return [...map.values()]
    .map((a) => ({
      ...a,
      avgScore: a.leads ? Math.round(a.scoreSum / a.leads) : 0,
      conversion: a.leads ? (a.ventas / a.leads) * 100 : 0,
    }))
    .sort((a, b) => b.ventas - a.ventas || b.avgScore - a.avgScore);
}

function renderProspectMiniTable(list) {
  if (!list.length) {
    return '<div class="table-wrap"><table><tbody><tr class="empty-row"><td>Sin leads para mostrar.</td></tr></tbody></table></div>';
  }
  return `
    <div class="table-wrap">
      <table>
        <thead><tr><th>Nombre</th><th>Teléfono</th><th>Score</th><th>Estado</th><th>Zona</th><th>Presupuesto</th><th>Vendedor</th></tr></thead>
        <tbody>
          ${list
            .map(
              (r) => `
            <tr>
              <td>${escapeHtml(r.nombre || '—')}</td>
              <td>${escapeHtml(r.phone)}</td>
              <td>${r.score ?? 0}</td>
              <td><span class="badge badge-${r.label}">${escapeHtml(r.label)}</span></td>
              <td>${escapeHtml(r.zona || '—')}</td>
              <td>${fmtMoney(r.presupuesto, r.presupuesto_moneda)}</td>
              <td>${escapeHtml(r.handled_by_name || r.vendor_name)}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

function renderAgentRanking(stats) {
  if (!stats.length) return '<p class="muted">Todavía no hay leads para calcular un ranking.</p>';
  return `
    <div class="table-wrap">
      <table>
        <thead><tr><th>#</th><th>Asesor</th><th>Leads</th><th>Ventas</th><th>Score prom.</th><th>Conv.</th></tr></thead>
        <tbody>
          ${stats
            .map(
              (a, i) => `
            <tr>
              <td>${i + 1}</td>
              <td>${escapeHtml(a.name)}</td>
              <td>${a.leads}</td>
              <td>${a.ventas}</td>
              <td>${a.avgScore}</td>
              <td>${a.conversion.toFixed(1)}%</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

function dashPlaceholder(icon, title, text) {
  return `<div class="placeholder-box"><div class="placeholder-icon">${icon}</div><h3>${escapeHtml(title)}</h3><p class="muted">${escapeHtml(text)}</p></div>`;
}

function dashHoy(rows) {
  const total = rows.length;
  const ventas = rows.filter(isVenta);
  const depositar = rows.filter(isPorDepositar);
  const conversion = total ? (ventas.length / total) * 100 : 0;
  const stats = computeAgentStats(rows);
  const top = stats[0];

  const priority = rows
    .filter((r) => r.estado_conversacion !== 'cerrado' && r.label !== 'DESCARTADO' && !isVenta(r))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .slice(0, 8);

  const today = new Date().toLocaleDateString('es-MX', { day: '2-digit', month: 'long', year: 'numeric' });

  return `
    <div class="dash-hero">
      <div class="dash-hero-icon">☀️</div>
      <div><h3>Buenos días</h3><p class="muted">${escapeHtml(today)}</p></div>
    </div>
    <div class="dash-cards-row">
      <div class="dash-note dash-note-ok">
        <strong>${conversion >= 15 ? 'Vas por buen camino.' : 'Todavía puedes mejorar.'}</strong>
        <p>${ventas.length} ventas de ${total} leads (${conversion.toFixed(1)}% conversión).</p>
      </div>
      <div class="dash-note dash-note-warn">
        <strong>${top ? `Lidera ${escapeHtml(top.name)}` : 'Sin datos de asesores todavía'}</strong>
        <p>${top ? `${top.ventas} ventas · score promedio ${top.avgScore}` : ''}</p>
      </div>
      <div class="dash-note dash-note-cold">
        <strong>${depositar.length} cliente(s) listos para depositar.</strong>
        <p>Tienes dinero sobre la mesa. Prioriza cerrar estos leads hoy.</p>
      </div>
    </div>
    <h3 class="section-title" style="margin-top:20px;">Prioridad de hoy</h3>
    ${renderProspectMiniTable(priority)}
  `;
}

function dashDueno(rows) {
  const total = rows.length;
  const ventas = rows.filter(isVenta);
  const revenue = ventas.reduce((s, r) => s + (r.presupuesto || 0), 0);
  const depositar = rows.filter(isPorDepositar).length;
  const conversion = total ? (ventas.length / total) * 100 : 0;
  const stats = computeAgentStats(rows);

  const status =
    conversion >= 15
      ? { dot: 'ok', title: 'Estás ganando dinero', text: `Conversión actual ${conversion.toFixed(1)}%.` }
      : conversion > 0
        ? { dot: 'warn', title: 'Vas mejorando', text: `Conversión actual ${conversion.toFixed(1)}%. Todavía hay margen.` }
        : {
            dot: 'off',
            title: 'Sin ventas registradas todavía',
            text: 'Marca la Etapa de un lead como "venta" desde la Bandeja Global cuando cierres uno para verlo aquí.',
          };

  return `
    <div class="dash-status dash-status-${status.dot}">
      <span class="dash-status-dot"></span>
      <div><h3>${escapeHtml(status.title)}</h3><p class="muted">${escapeHtml(status.text)}</p></div>
    </div>
    <div class="dash-cards-row">
      <div class="stat-card"><span class="stat-value">${ventas.length}</span><span class="stat-label">Ventas</span></div>
      <div class="stat-card"><span class="stat-value">${fmtMoney(revenue, 'MXN')}</span><span class="stat-label">Revenue</span></div>
      <div class="stat-card"><span class="stat-value">${depositar}</span><span class="stat-label">Por depositar</span></div>
    </div>
    <h3 class="section-title" style="margin-top:20px;">Ranking de asesores</h3>
    ${renderAgentRanking(stats)}
  `;
}

function dashEmbudo(rows) {
  const counts = {
    'Por depositar': rows.filter(isPorDepositar).length,
    Calificado: rows.filter((r) => r.label === 'CALIFICADO').length,
    Tibio: rows.filter((r) => r.label === 'TIBIO').length,
    Frío: rows.filter((r) => r.label === 'FRIO').length,
    Descartado: rows.filter((r) => r.label === 'DESCARTADO').length,
  };
  const max = Math.max(1, ...Object.values(counts));
  const avgScore = rows.length ? Math.round(rows.reduce((s, r) => s + (r.score ?? 0), 0) / rows.length) : 0;
  const highScore = rows.filter((r) => (r.score ?? 0) >= 80).length;

  return `
    <p class="muted">Score promedio: ${avgScore} · Score 80+: ${highScore} leads</p>
    <div class="dash-bars" style="margin-top:14px;">
      ${Object.entries(counts)
        .map(
          ([label, n]) => `
        <div class="dash-bar-row">
          <span class="dash-bar-label">${escapeHtml(label)}</span>
          <div class="dash-bar-track"><div class="dash-bar-fill" style="width:${(n / max) * 100}%"></div></div>
          <span class="dash-bar-value">${n}</span>
        </div>`
        )
        .join('')}
    </div>
  `;
}

function dashAsesores(rows) {
  const stats = computeAgentStats(rows);
  if (!stats.length) return '<p class="muted">Todavía no hay leads registrados.</p>';
  return `
    <div class="table-wrap">
      <table>
        <thead><tr><th>Asesor</th><th>Leads</th><th>Frío</th><th>Tibio</th><th>Calificado</th><th>Descartado</th><th>Por depositar</th><th>Ventas</th><th>Conv.</th><th>Revenue</th></tr></thead>
        <tbody>
          ${stats
            .map(
              (a) => `
            <tr>
              <td>${escapeHtml(a.name)}</td>
              <td>${a.leads}</td>
              <td>${a.frio}</td>
              <td>${a.tibio}</td>
              <td>${a.calificado}</td>
              <td>${a.descartado}</td>
              <td>${a.depositar}</td>
              <td>${a.ventas}</td>
              <td>${a.conversion.toFixed(1)}%</td>
              <td>${fmtMoney(a.revenue, 'MXN')}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

function dashPerdidos(rows) {
  const perdidos = rows.filter((r) => r.label === 'DESCARTADO');
  const altoValor = perdidos.filter((r) => (r.presupuesto ?? 0) >= ALTO_VALOR_THRESHOLD).length;
  const avgScore = perdidos.length ? Math.round(perdidos.reduce((s, r) => s + (r.score ?? 0), 0) / perdidos.length) : 0;
  const recientes = [...perdidos].sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at)).slice(0, 10);

  return `
    <div class="dash-cards-row">
      <div class="stat-card"><span class="stat-value">${perdidos.length}</span><span class="stat-label">Total perdidos</span></div>
      <div class="stat-card"><span class="stat-value">${altoValor}</span><span class="stat-label">Alto valor (≥ ${fmtMoney(ALTO_VALOR_THRESHOLD, 'MXN')})</span></div>
      <div class="stat-card"><span class="stat-value">${avgScore}</span><span class="stat-label">Score promedio</span></div>
    </div>
    <h3 class="section-title" style="margin-top:20px;">Leads perdidos recientes</h3>
    ${renderProspectMiniTable(recientes)}
  `;
}

function dashSalud(rows) {
  const stats = computeAgentStats(rows);
  if (!stats.length) return '<p class="muted">Todavía no hay leads registrados.</p>';

  const cards = stats
    .map((a) => {
      const calidad = a.leads ? (a.calificado / a.leads) * 100 : 0;
      const health = Math.round(a.conversion * 0.4 + a.avgScore * 0.3 + calidad * 0.3);
      return `
      <div class="health-card">
        <div class="health-card-top">
          <div class="avatar" style="background:${colorFor(a.name)}">${initials(a.name)}</div>
          <div><strong>${escapeHtml(a.name)}</strong><div class="muted">${a.leads} leads</div></div>
          <span class="health-score">${health}</span>
        </div>
        <div class="health-bars">
          <div class="health-bar"><span>Conversión</span><div class="dash-bar-track"><div class="dash-bar-fill" style="width:${Math.min(100, a.conversion)}%"></div></div><span>${a.conversion.toFixed(0)}</span></div>
          <div class="health-bar"><span>Score</span><div class="dash-bar-track"><div class="dash-bar-fill" style="width:${Math.min(100, a.avgScore)}%"></div></div><span>${a.avgScore}</span></div>
          <div class="health-bar"><span>Calidad</span><div class="dash-bar-track"><div class="dash-bar-fill" style="width:${Math.min(100, calidad)}%"></div></div><span>${calidad.toFixed(0)}</span></div>
        </div>
      </div>`;
    })
    .join('');

  return `
    <p class="hint" style="margin-bottom:14px;">Score compuesto simplificado: 40% conversión + 30% score promedio + 30% % de leads calificados. Es una referencia rápida, no una métrica oficial.</p>
    <div class="health-grid">${cards}</div>
  `;
}

const DASH_TABS = {
  hoy: dashHoy,
  dueno: dashDueno,
  embudo: dashEmbudo,
  asesores: dashAsesores,
  perdidos: dashPerdidos,
  salud: dashSalud,
  productos: () =>
    dashPlaceholder(
      '📦',
      'Sin catálogo de productos',
      'Este CRM todavía no tiene un catálogo de productos con ventas asociadas. Cuando exista, aquí verás unidades vendidas y revenue por producto.'
    ),
  anuncios: () =>
    dashPlaceholder(
      '📣',
      'Sin integración con Meta Ads',
      'El rendimiento por anuncio requiere conectar la cuenta de Meta Ads. Todavía no está integrado en este CRM.'
    ),
};

function renderDashboardTab() {
  const builder = DASH_TABS[state.dashTab] ?? dashHoy;
  dashPanelEl.innerHTML = builder(state.dashboardRows);
}

dashTabsEl.addEventListener('click', (ev) => {
  const btn = ev.target.closest('.chip');
  if (!btn) return;
  state.dashTab = btn.dataset.dashTab;
  dashTabsEl.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-active', c === btn));
  renderDashboardTab();
});

// ── Vencimiento del plan ─────────────────────────────────────────────────────
// plan_expires_at = último día de acceso (inclusive, hora de Lima); null = sin vencimiento.

const limaToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
const daysUntil = (dateStr) => Math.round((Date.parse(`${dateStr}T00:00:00Z`) - Date.parse(`${limaToday()}T00:00:00Z`)) / 86400000);
const fmtPlanDate = (dateStr) => new Date(`${dateStr}T12:00:00Z`).toLocaleDateString('es-PE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const addDays = (dateStr, n) => new Date(Date.parse(`${dateStr}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function orgPlanCell(o) {
  if (!o.plan_expires_at) return '<span class="role-badge role-badge-info">Sin vencimiento</span>';
  const d = daysUntil(o.plan_expires_at);
  const label = fmtPlanDate(o.plan_expires_at);
  if (d < 0) return `<span class="role-badge role-badge-off">Vencido</span><br><small class="muted">${label}</small>`;
  if (d <= 7) return `<span class="role-badge role-badge-warn">${d === 0 ? 'Vence hoy' : `Vence en ${d} d`}</span><br><small class="muted">${label}</small>`;
  return `<span class="role-badge role-badge-ok">Vigente</span><br><small class="muted">hasta ${label}</small>`;
}

// Aviso para el administrador cuando faltan 7 días o menos (los vendedores no lo ven).
function renderPlanBanner() {
  const banner = document.getElementById('plan-banner');
  const end = state.me?.organization?.plan_expires_at;
  if (!end || !state.me.isAdmin || state.me.isSuperAdmin) {
    banner.hidden = true;
    return;
  }
  const d = daysUntil(end);
  banner.hidden = d > 7;
  if (d > 7) return;
  banner.textContent =
    d === 0
      ? `Tu plan vence hoy (${fmtPlanDate(end)}). Renuévalo para no perder el acceso.`
      : `Tu plan vence en ${d} ${d === 1 ? 'día' : 'días'} (${fmtPlanDate(end)}). Renuévalo para no perder el acceso.`;
}

// ── Aviso de canales QR caídos ───────────────────────────────────────────────
// Un canal QR que ya estuvo conectado y perdió la sesión (evolution_disconnected_at)
// deja al bot sin responder. Se avisa con un banner; el aviso por WhatsApp lo manda
// whatsapp-handler. Se consulta cada minuto porque vendors no se publica en Realtime
// (por sus columnas con claves).

const channelAlertEl = document.getElementById('channel-alert');
const CHANNEL_HEALTH_MS = 60000;

const AI_ERROR_TEXT = {
  credits: 'se acabó el saldo o los créditos de la API',
  key: 'la clave de la API es inválida o fue revocada',
  rate: 'se alcanzó el límite de uso de la API',
  model: 'el modelo configurado no existe o no está disponible',
  other: 'la API de la IA no está respondiendo',
};

function renderChannelAlert() {
  const mine = state.me?.isAdmin ? state.vendors : visibleVendors();
  const down = mine.filter((v) => v.channel_type === 'evolution' && !v.evolution_connected && v.evolution_disconnected_at);
  const aiDown = mine.filter((v) => v.ai_error_kind);
  channelAlertEl.hidden = !down.length && !aiDown.length;
  if (channelAlertEl.hidden) return;
  const canReconnect = can('config.manage_channels');
  const rows = [];
  if (down.length === 1) {
    const v = down[0];
    rows.push(`<div class="channel-alert-row"><span>⚠️ El canal <b>${escapeHtml(v.name)}</b> perdió la conexión de WhatsApp ${agTimeAgo(v.evolution_disconnected_at)}. El bot no está respondiendo.</span>
      ${canReconnect ? `<button type="button" data-alert-reconnect="${v.id}">Reconectar con QR</button>` : ''}</div>`);
  } else if (down.length) {
    rows.push(`<div class="channel-alert-row"><span>⚠️ ${down.length} canales perdieron la conexión de WhatsApp: ${down.map((v) => `<b>${escapeHtml(v.name)}</b>`).join(', ')}. El bot no está respondiendo en ellos.</span>
      ${canReconnect ? '<button type="button" data-alert-reconnect="">Ver canales</button>' : ''}</div>`);
  }
  for (const v of aiDown) {
    rows.push(`<div class="channel-alert-row"><span>🚨 El bot del canal <b>${escapeHtml(v.name)}</b> no está respondiendo desde ${agTimeAgo(v.ai_error_at)}: ${AI_ERROR_TEXT[v.ai_error_kind] || AI_ERROR_TEXT.other}.</span>
      ${canReconnect ? `<button type="button" data-alert-ai="${v.id}">Revisar canal</button>` : ''}</div>`);
  }
  channelAlertEl.innerHTML = rows.join('');
}

channelAlertEl.addEventListener('click', async (ev) => {
  const aiBtn = ev.target.closest('[data-alert-ai]');
  if (aiBtn) {
    await setSection('canales-lista');
    cnState.selectedId = aiBtn.dataset.alertAi;
    renderVendorCards();
    return;
  }
  const btn = ev.target.closest('[data-alert-reconnect]');
  if (!btn) return;
  const id = btn.dataset.alertReconnect;
  await setSection('canales-lista');
  if (id) {
    cnState.selectedId = id;
    renderVendorCards();
    reconnectVendorQr(id);
  } else {
    const first = state.vendors.find((v) => v.channel_type === 'evolution' && !v.evolution_connected && v.evolution_disconnected_at);
    if (first) {
      cnState.selectedId = first.id;
      renderVendorCards();
    }
  }
});

async function pollChannelHealth() {
  if (!state.me || document.hidden) return;
  const { data, error } = await supabase.from('vendors').select('id, evolution_connected, evolution_disconnected_at, ai_last_ok_at, ai_error_kind, ai_error_detail, ai_error_at');
  if (error || !data) return;
  let changed = false;
  for (const row of data) {
    const v = state.vendors.find((x) => x.id === row.id);
    if (v && (v.evolution_connected !== row.evolution_connected || v.evolution_disconnected_at !== row.evolution_disconnected_at || v.ai_error_kind !== row.ai_error_kind || v.ai_last_ok_at !== row.ai_last_ok_at)) {
      Object.assign(v, row);
      changed = true;
    }
  }
  renderChannelAlert();
  if (changed) renderVendorCards();
}
setInterval(pollChannelHealth, CHANNEL_HEALTH_MS);

// ── Límites del plan por empresa ─────────────────────────────────────────────

const fmtBytes = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.round(b / 1048576)} MB`);
const pctOf = (used, max) => (max > 0 ? Math.min(100, Math.round((used / max) * 100)) : used > 0 ? 100 : 0);

function orgUsageCell(o) {
  const u = o.usage;
  if (!u) return '<span class="muted">—</span>';
  return `<span class="org-usage">IA ${Number(u.ai_used).toLocaleString('es-PE')} / ${Number(u.ai_max).toLocaleString('es-PE')}<br>Archivos ${fmtBytes(u.storage_bytes)} / ${fmtBytes(u.storage_max_bytes)}</span>`;
}

const orgLimitsOverlay = document.getElementById('org-limits-overlay');
const orgLimitsForm = document.getElementById('org-limits-form');
const orgLimitsStatus = document.getElementById('org-limits-status');
let orgLimitsTarget = null;

function openOrgLimits(org) {
  orgLimitsTarget = org;
  document.getElementById('org-limits-title').textContent = `Límites del plan · ${org.name}`;
  for (const key of ['max_channels', 'max_agents', 'max_ai_messages']) orgLimitsForm.elements[key].value = org[key];
  orgLimitsForm.elements.max_storage_mb.value = org.max_storage_mb;
  orgLimitsForm.elements.plan_expires_at.value = org.plan_expires_at ?? '';
  renderSectionPicker(document.getElementById('org-limits-sections'), org.enabled_sections);
  orgLimitsStatus.textContent = '';
  orgLimitsOverlay.hidden = false;
}

orgLimitsForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const org = orgLimitsTarget;
  const limits = {};
  for (const key of ['max_channels', 'max_agents', 'max_ai_messages', 'max_storage_mb']) {
    const n = Number.parseInt(orgLimitsForm.elements[key].value, 10);
    if (!Number.isInteger(n) || n < 0) {
      orgLimitsStatus.textContent = 'Usa números enteros mayores o iguales a 0.';
      orgLimitsStatus.className = 'settings-status err';
      return;
    }
    limits[key] = n;
  }
  limits.plan_expires_at = orgLimitsForm.elements.plan_expires_at.value || null;
  limits.enabled_sections = readSectionPicker(document.getElementById('org-limits-sections'));
  orgLimitsStatus.textContent = 'Guardando…';
  orgLimitsStatus.className = 'settings-status';
  try {
    await callAdminUsers('set_organization_limits', { organization_id: org.id, ...limits });
  } catch (err) {
    orgLimitsStatus.textContent = `Error: ${err.message}`;
    orgLimitsStatus.className = 'settings-status err';
    return;
  }
  orgLimitsOverlay.hidden = true;
  await loadOrganizations();
  if (org.id === state.me.organization.id) {
    Object.assign(state.me.organization, { max_channels: limits.max_channels, max_agents: limits.max_agents, plan_expires_at: limits.plan_expires_at, enabled_sections: limits.enabled_sections });
    renderChannelLimit();
  }
});
// "+30 días": renueva desde la fecha actual de vencimiento o desde hoy, lo que sea más tarde.
document.getElementById('org-limits-renew').addEventListener('click', () => {
  const field = orgLimitsForm.elements.plan_expires_at;
  const base = field.value && field.value > limaToday() ? field.value : limaToday();
  field.value = addDays(base, 30);
});
document.getElementById('org-limits-close').addEventListener('click', () => (orgLimitsOverlay.hidden = true));
orgLimitsOverlay.addEventListener('click', (ev) => {
  if (ev.target === orgLimitsOverlay) orgLimitsOverlay.hidden = true;
});

// Tarjeta "Uso del plan" en Canales (el administrador ve cuánto lleva de cada tope).
const cnUsageEl = document.getElementById('cn-usage');

async function loadPlanUsage() {
  if (!state.me?.isAdmin) return;
  try {
    renderPlanUsage(await callAdminUsers('get_usage'));
  } catch (err) {
    console.warn('No se pudo cargar el uso del plan:', err.message);
  }
}

function renderPlanUsage(u) {
  const rows = [
    ['Canales de WhatsApp', u.channels.used, u.channels.max, `${u.channels.used} de ${u.channels.max}`],
    ['Vendedores', u.agents.used, u.agents.max, `${u.agents.used} de ${u.agents.max}`],
    ['Respuestas de IA este mes', u.ai_used, u.ai_max, `${Number(u.ai_used).toLocaleString('es-PE')} de ${Number(u.ai_max).toLocaleString('es-PE')}`],
    ['Almacenamiento de archivos', u.storage_bytes, u.storage_max_bytes, `${fmtBytes(u.storage_bytes)} de ${fmtBytes(u.storage_max_bytes)}`],
  ];
  const aiFull = u.ai_used >= u.ai_max;
  const storageFull = u.storage_bytes >= u.storage_max_bytes;
  cnUsageEl.hidden = false;
  cnUsageEl.innerHTML = `
    <div class="cn-load-head"><h3>Uso del plan</h3></div>
    <div class="plan-usage">
      ${rows.map(([label, used, max, text]) => {
        const p = pctOf(used, max);
        return `<div class="plan-row"><div class="plan-row-top"><span>${label}</span><b>${text}</b></div><div class="ag-bar-track"><div class="${p >= 100 ? 'is-full' : p >= 80 ? 'is-warn' : ''}" style="width:${p}%"></div></div></div>`;
      }).join('')}
    </div>
    ${aiFull ? '<p class="plan-alert">La IA está en pausa: se agotaron las respuestas de este mes. Tu equipo puede seguir respondiendo a mano. Pide ampliar el plan.</p>' : ''}
    ${storageFull ? '<p class="plan-alert">Se agotó el almacenamiento: ya no se guardan archivos nuevos. Los adjuntos de más de 90 días se borran solos.</p>' : ''}
    <p class="plan-note">Los adjuntos se conservan 90 días; después se borra el archivo y el mensaje se mantiene.</p>`;
}

// ── Render: Canales (lista + detalle) ────────────────────────────────────────
// Tabla de canales con filtros, carga por asesor y un panel de detalle del canal
// seleccionado. Todo sale de state.vendors / state.agents (datos reales de la empresa).

const cnState = { selectedId: null, filter: 'todos', search: '', agent: '' };
const cnTabsEl = document.getElementById('cn-tabs');
const cnSearchEl = document.getElementById('cn-search');
const cnAgentFilterEl = document.getElementById('cn-agent-filter');
const cnTableEl = document.getElementById('cn-table');
const cnLoadEl = document.getElementById('cn-load');
const cnDetailEl = document.getElementById('cn-detail');
const cnEyebrowEl = document.getElementById('cn-eyebrow');
const cnBadgeEl = document.getElementById('nav-canales-badge');

// Número de WhatsApp del canal. Canal Meta: el que se registró. Canal QR: el que Evolution dice que está vinculado
// (connected_phone). vendors.phone_number en un canal QR es el teléfono del asesor que recibe avisos, no el del canal.
const vendorNumber = (v) => (v.channel_type === 'meta' ? v.phone_number : v.connected_phone) || null;

// Canales QR conectados antes de existir connected_phone: se pide el número una vez por sesión (acción check).
const phoneSyncTried = new Set();
async function syncMissingConnectedPhones() {
  const todo = state.vendors.filter((v) => v.channel_type === 'evolution' && v.evolution_connected && !v.connected_phone && !phoneSyncTried.has(v.id));
  if (!todo.length) return;
  let changed = false;
  for (const v of todo) {
    phoneSyncTried.add(v.id);
    try {
      const r = await callEvolutionConnect({ action: 'check', vendor_id: v.id });
      if (r?.connected_phone) { v.connected_phone = r.connected_phone; changed = true; }
    } catch { /* sin permiso o Evolution no responde: se deja en "—" */ }
  }
  if (changed) renderVendorCards();
}

const isVendorConnected = (v) => (v.channel_type === 'meta' ? Boolean(v.meta_verified) : Boolean(v.evolution_connected));
// La IA responde en el canal si tiene clave y el interruptor del canal está encendido.
const isVendorAiOn = (v) => Boolean(v.ai_key_set) && v.ia_enabled !== false;
const vendorAgent = (v) => state.agents.find((a) => a.id === v.assigned_agent_id);

function cnAvatar(name, id, small = false) {
  return `<span class="cn-avatar ${small ? 'is-sm' : ''}" style="background:${colorFor(id)}">${escapeHtml(initials(name))}</span>`;
}

function cnFiltered() {
  const q = cnState.search.trim().toLowerCase();
  return state.vendors.filter((v) => {
    if (cnState.filter === 'conectados' && !isVendorConnected(v)) return false;
    if (cnState.filter === 'desconectados' && isVendorConnected(v)) return false;
    if (cnState.filter === 'ia-inactiva' && isVendorAiOn(v)) return false;
    if (cnState.agent === '__none' && v.assigned_agent_id) return false;
    if (cnState.agent && cnState.agent !== '__none' && v.assigned_agent_id !== cnState.agent) return false;
    if (q && !`${v.name} ${vendorNumber(v) ?? ''}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderVendorCards() {
  const vendors = state.vendors;
  const advisors = state.agents.filter((a) => vendors.some((v) => v.assigned_agent_id === a.id));
  const n = vendors.length;
  cnEyebrowEl.textContent = `${n} ${n === 1 ? 'número' : 'números'} de WhatsApp · ${state.agents.length} ${state.agents.length === 1 ? 'asesor' : 'asesores'}`;
  cnBadgeEl.textContent = n;
  cnBadgeEl.hidden = !n;

  if (!vendors.some((v) => v.id === cnState.selectedId)) cnState.selectedId = vendors[0]?.id ?? null;

  // Filtros
  const count = (fn) => vendors.filter(fn).length;
  const tabs = [
    ['todos', 'Todos', n],
    ['conectados', 'Conectados', count(isVendorConnected)],
    ['desconectados', 'Desconectados', count((v) => !isVendorConnected(v))],
    ['ia-inactiva', 'IA inactiva', count((v) => !isVendorAiOn(v))],
  ];
  cnTabsEl.innerHTML = tabs
    .map(([k, l, c]) => `<button type="button" class="${cnState.filter === k ? 'is-active' : ''}" data-cn-filter="${k}">${l} <span>${c}</span></button>`)
    .join('');
  const agentOptions =
    '<option value="">Todos los asesores</option><option value="__none">Sin asignar</option>' +
    state.agents.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
  if (cnAgentFilterEl.dataset.sig !== agentOptions) {
    cnAgentFilterEl.innerHTML = agentOptions;
    cnAgentFilterEl.dataset.sig = agentOptions;
  }
  cnAgentFilterEl.value = cnState.agent;

  // Tabla
  const list = cnFiltered();
  if (!n) {
    cnTableEl.innerHTML = '<div class="ag-empty"><b>Todavía no tienes canales</b><p>Crea uno con “Agregar canal” y conecta tu WhatsApp.</p></div>';
  } else {
    cnTableEl.innerHTML = `
      <div class="cn-row cn-row-head"><span>CANAL</span><span>ESTADO</span><span>IA</span><span>ASESOR</span><span></span></div>
      ${list.length ? list.map((v) => {
        const connected = isVendorConnected(v);
        const agent = vendorAgent(v);
        return `<div class="cn-row ${v.id === cnState.selectedId ? 'is-selected' : ''}" data-id="${v.id}">
          <span class="cn-channel">${cnAvatar(v.name, v.id)}<span><b>${escapeHtml(v.name)}</b><small>${escapeHtml(vendorNumber(v) ? agFormatPhone(vendorNumber(v)) : '—')}</small></span></span>
          <span><span class="cn-pill ${connected ? 'is-on' : 'is-off'}">${connected ? 'Conectado' : 'Sin conectar'}</span></span>
          <span class="cn-ia-cell">${v.ai_key_set
            ? `<label class="switch" title="${v.ia_enabled !== false ? 'Apagar la IA en todos los chats de este canal' : 'Encender la IA en este canal'}"><input type="checkbox" data-cn-ia="${v.id}" ${v.ia_enabled !== false ? 'checked' : ''} ${can('config.manage_channels') || can('config.ai_settings') ? '' : 'disabled'} /><span class="switch-track"></span></label>${cnV2Toggle(v)}${v.ai_error_kind
              ? `<span class="cn-pill is-off" title="${escapeHtml(v.ai_error_detail || '')}">⚠️ ${v.ai_error_kind === 'credits' ? 'Sin saldo' : v.ai_error_kind === 'key' ? 'Clave inválida' : v.ai_error_kind === 'rate' ? 'Límite de uso' : v.ai_error_kind === 'model' ? 'Modelo inválido' : 'IA caída'}</span>`
              : v.ai_last_ok_at ? `<small class="muted" title="Última respuesta correcta de la IA">respondió ${agTimeAgo(v.ai_last_ok_at)}</small>` : ''}`
            : '<span class="cn-pill is-off">Sin configurar</span>'}</span>
          <span class="cn-advisor">${agent ? `${cnAvatar(agent.name, agent.id, true)}${escapeHtml(agent.name)}` : '<span class="muted">Sin asignar</span>'}</span>
          <span class="cn-chevron">›</span>
        </div>`;
      }).join('') : '<div class="ag-empty"><p>Ningún canal coincide con los filtros.</p></div>'}
      <div class="cn-foot"><span>Mostrando ${list.length} de ${n} ${n === 1 ? 'canal' : 'canales'}</span><span>Selecciona un canal para ver su prompt e integraciones</span></div>`;
  }

  // Carga por asesor
  cnLoadEl.innerHTML = advisors.length
    ? `<div class="cn-load-head"><h3>Carga por asesor</h3>${can('users.manage_users') ? '<button type="button" class="cn-link" data-cn-act="advisors">Gestionar asesores</button>' : ''}</div>
       <div class="cn-load-grid">${advisors.map((a) => {
         const c = vendors.filter((v) => v.assigned_agent_id === a.id).length;
         return `<div class="cn-load-item">${cnAvatar(a.name, a.id)}<span><b>${escapeHtml(a.name)}</b><small>${c} ${c === 1 ? 'canal activo' : 'canales activos'}</small></span></div>`;
       }).join('')}</div>`
    : `<div class="cn-load-head"><h3>Carga por asesor</h3>${can('users.manage_users') ? '<button type="button" class="cn-link" data-cn-act="advisors">Gestionar asesores</button>' : ''}</div>
       <div class="ag-empty"><p>Aún no hay canales asignados a un asesor.</p></div>`;

  renderCanalDetail();
}

// ── Revisión del bot: ¿está contestando de verdad? ───────────────────────────
// bot_activity (RPC, respeta RLS) resume por canal los últimos N horas: clientes que escribieron,
// respuestas de la IA y de personas, y clientes cuyo último mensaje quedó sin contestar.

const cnHealthBtn = document.getElementById('cn-health-btn');
const cnHealthHours = document.getElementById('cn-health-hours');
const cnHealthResult = document.getElementById('cn-health-result');

function botVerdict(r) {
  const waitingOn = r.unanswered.filter((u) => u.ia_on);
  const live = r.live;
  if (r.ai_error_kind) return { cls: 'is-bad', icon: '🚨', text: `La IA está fallando: ${AI_ERROR_TEXT[r.ai_error_kind] || AI_ERROR_TEXT.other}.` };
  if (live?.evolution_state && live.evolution_state !== 'open') return { cls: 'is-bad', icon: '🔌', text: `El WhatsApp de este canal no está vinculado (estado: ${live.evolution_state}). Reconéctalo con QR.`, reconnect: true };
  if (live?.webhook_ok === false) return { cls: 'is-bad', icon: '🔌', text: 'El WhatsApp figura conectado, pero el canal no está enviando los mensajes al CRM. Por eso no llegan ni se responden.', fix: true };
  if (waitingOn.length) return { cls: 'is-bad', icon: '⚠️', text: `${waitingOn.length} ${waitingOn.length === 1 ? 'cliente sin respuesta' : 'clientes sin respuesta'} aunque la IA está encendida. Revisa el canal.` };
  if (!r.clients_written) {
    const last = r.last_user_at ? ` El último cliente escribió ${agTimeAgo(r.last_user_at)}.` : '';
    const ok = live?.evolution_state === 'open' && live.webhook_ok ? ' La conexión está bien.' : '';
    return { cls: 'is-idle', icon: '💤', text: `No llegó ningún mensaje de clientes en este período.${last}${ok} Si esperabas mensajes, revisa que el WhatsApp siga vinculado en el teléfono.` };
  }
  if (!r.ia_on) return { cls: 'is-idle', icon: '⏸', text: `IA apagada o sin clave: ${r.clients_written} ${r.clients_written === 1 ? 'cliente escribió' : 'clientes escribieron'}, atiende una persona.` };
  if (!r.ai_replies && !r.human_replies) return { cls: 'is-bad', icon: '⚠️', text: 'Escribieron clientes y nadie les respondió.' };
  return { cls: 'is-ok', icon: '✅', text: `Respondiendo bien: ${r.ai_replies} respuestas de la IA${r.human_replies ? ` y ${r.human_replies} de personas` : ''}.` };
}

async function runBotHealth() {
  const hours = Number(cnHealthHours.value);
  cnHealthBtn.disabled = true;
  cnHealthBtn.textContent = 'Revisando…';
  try {
    const { data, error } = await supabase.rpc('bot_activity', { p_hours: hours });
    if (error) throw new Error(error.message);
    const visible = new Set((state.me?.isAdmin ? state.vendors : visibleVendors()).map((v) => v.id));
    const rows = (data || []).filter((r) => visible.has(r.vendor_id));
    // Estado real en Evolution (la marca "conectado" puede estar desfasada). Solo quien administra canales puede consultarlo.
    if (can('config.manage_channels')) {
      await Promise.all(rows.filter((r) => r.channel_type === 'evolution').map(async (r) => {
        try {
          r.live = await callEvolutionConnect({ action: 'check', vendor_id: r.vendor_id });
        } catch (e) {
          r.live = null;
        }
      }));
    }
    cnHealthResult.hidden = false;
    cnHealthResult.innerHTML = rows.length
      ? rows.map((r) => {
          const v = botVerdict(r);
          const waiting = r.unanswered.slice(0, 8).map((u) => `<li>${escapeHtml(u.name || agFormatPhone(u.phone))} · esperando ${agTimeAgo(u.since)}${u.ia_on ? '' : ' <small>(IA apagada en este chat)</small>'}</li>`).join('');
          const action = v.fix ? `<button type="button" class="btn" data-health-fix="${r.vendor_id}">Reparar conexión</button>`
            : v.reconnect ? `<button type="button" class="btn" data-health-reconnect="${r.vendor_id}">Reconectar con QR</button>` : '';
          return `<div class="cn-health-row ${v.cls}">
            <div class="cn-health-main"><b>${escapeHtml(r.name)}</b><span>${v.icon} ${v.text}</span></div>
            ${action}
            <div class="cn-health-stats"><span>${r.clients_written} escribieron</span><span>${r.ai_replies} IA</span><span>${r.human_replies} personas</span><span>${r.last_ai_reply_at ? `última respuesta IA ${agTimeAgo(r.last_ai_reply_at)}` : 'la IA nunca ha respondido'}</span></div>
            ${waiting ? `<ul class="cn-health-wait">${waiting}</ul>` : ''}
          </div>`;
        }).join('')
      : '<p class="muted">No hay canales para revisar.</p>';
  } catch (err) {
    cnHealthResult.hidden = false;
    cnHealthResult.innerHTML = `<p class="settings-status err">No se pudo revisar: ${escapeHtml(err.message)}</p>`;
  } finally {
    cnHealthBtn.disabled = false;
    cnHealthBtn.textContent = 'Revisar ahora';
  }
}

cnHealthResult.addEventListener('click', async (ev) => {
  const fix = ev.target.closest('[data-health-fix]');
  const rec = ev.target.closest('[data-health-reconnect]');
  if (fix) {
    fix.disabled = true;
    fix.textContent = 'Reparando…';
    try {
      await callEvolutionConnect({ action: 'fix_webhook', vendor_id: fix.dataset.healthFix });
      await runBotHealth();
    } catch (err) {
      fix.disabled = false;
      fix.textContent = 'Reparar conexión';
      notify(`No se pudo reparar: ${err.message}`);
    }
  } else if (rec) {
    cnState.selectedId = rec.dataset.healthReconnect;
    renderVendorCards();
    reconnectVendorQr(rec.dataset.healthReconnect);
  }
});
cnHealthBtn.addEventListener('click', runBotHealth);

function renderCanalDetail() {
  const v = state.vendors.find((x) => x.id === cnState.selectedId);
  if (!v) {
    cnDetailEl.innerHTML = '<div class="ag-empty"><p>Selecciona un canal para ver su detalle.</p></div>';
    return;
  }
  const connected = isVendorConnected(v);
  const agent = vendorAgent(v);
  const keywords = v.keywords ?? [];
  const canManage = can('config.manage_channels');
  const canAi = can('config.ai_settings');
  const words = (v.system_prompt ?? '').split(/\s+/).filter(Boolean).length;
  cnDetailEl.innerHTML = `
    <div class="cn-d-head">
      <span class="cn-avatar is-lg" style="background:${colorFor(v.id)}">${escapeHtml(initials(v.name))}</span>
      <div><div class="cn-d-name">${escapeHtml(v.name)}</div><div class="cn-d-phone">${escapeHtml(vendorNumber(v) ? agFormatPhone(vendorNumber(v)) : '—')}</div></div>
    </div>
    <div class="cn-d-pills">
      <span class="cn-pill ${connected ? 'is-on' : 'is-off'}">${connected ? 'Conectado' : 'Sin conectar'}</span>
      <span class="cn-pill ${isVendorAiOn(v) ? 'is-ia' : 'is-off'}">${!v.ai_key_set ? 'IA sin configurar' : v.ia_enabled === false ? 'IA apagada en el canal' : '⚡ IA respondiendo'}</span>
      <span class="cn-pill is-type">${v.channel_type === 'meta' ? 'Meta oficial' : 'Conexión QR'}</span>
    </div>

    ${!connected && v.channel_type === 'evolution' && canManage
      ? '<div class="cn-reconnect"><p>La sesión de WhatsApp de este canal se cerró. Escanea un QR nuevo para volver a recibir y responder mensajes.</p><button type="button" class="ag-btn-primary" data-cn-act="reconnect">📱 Reconectar con QR</button></div>'
      : ''}

    <div class="cn-d-sec">
      <div class="cn-d-label"><span>ASESOR ASIGNADO</span>${canManage ? '<button type="button" class="cn-link" data-cn-act="assign">Cambiar</button>' : ''}</div>
      ${agent
        ? `<div class="cn-d-agent">${cnAvatar(agent.name, agent.id)}<span><b>${escapeHtml(agent.name)}</b>${agent.email ? `<small>${escapeHtml(agent.email)}</small>` : ''}</span></div>`
        : '<p class="muted cn-d-empty">Sin asignar</p>'}
    </div>

    <div class="cn-d-sec">
      <div class="cn-d-label"><span>PROMPT DE LA IA</span>${canAi ? '<button type="button" class="cn-link" data-cn-act="settings">Editar</button>' : ''}</div>
      <div class="cn-d-prompt">${v.system_prompt ? `${escapeHtml(v.system_prompt)}<small>${words.toLocaleString('es-PE')} palabras</small>` : '<span class="muted">Sin prompt configurado.</span>'}</div>
    </div>

    <div class="cn-d-sec">
      <div class="cn-d-label"><span>PALABRAS CLAVE</span></div>
      ${keywords.length
        ? `<div class="vendor-keywords">${keywords.map((k) => `<span class="keyword-chip">${escapeHtml(k)}</span>`).join('')}</div>`
        : `<button type="button" class="cn-add-kw" ${canAi ? 'data-cn-act="settings"' : 'disabled'}>+ Agregar palabras que activan respuestas</button>`}
    </div>

    <div class="cn-d-sec">
      <div class="cn-d-label"><span>INTEGRACIONES</span></div>
      <div class="cn-integ"><span class="cn-integ-ico">📊</span><b>Pixel de Meta</b><small>Próximamente</small></div>
      <div class="cn-integ"><span class="cn-integ-ico">📋</span><b>Formularios</b><small>Próximamente</small></div>
    </div>

    <div class="cn-d-actions">
      ${canAi ? '<button type="button" class="ag-btn-primary" data-cn-act="settings">⚙ Configurar canal</button>' : ''}
      <button type="button" class="ag-btn ag-btn-sq" data-cn-act="chats" title="Ver conversaciones" aria-label="Ver conversaciones">💬</button>
      <button type="button" class="ag-btn ag-btn-sq" disabled title="Importar: próximamente" aria-label="Importar">⬇</button>
      ${canManage ? '<button type="button" class="ag-btn ag-btn-sq cn-danger" data-cn-act="delete" title="Eliminar canal" aria-label="Eliminar canal">🗑</button>' : ''}
    </div>`;
}

viewCanales.addEventListener('click', async (ev) => {
  const filter = ev.target.closest('[data-cn-filter]');
  if (filter) {
    cnState.filter = filter.dataset.cnFilter;
    return renderVendorCards();
  }
  if (ev.target.closest('.cn-ia-cell')) return; // el interruptor de IA no selecciona la fila
  const act = ev.target.closest('[data-cn-act]')?.dataset.cnAct;
  const id = cnState.selectedId;
  if (act === 'reconnect') return reconnectVendorQr(id);
  if (act === 'settings') return openSettings(id);
  if (act === 'assign') return openAssign(id);
  if (act === 'chats') return setSection(`vendor:${id}`);
  if (act === 'delete') return deleteVendor(id);
  if (act === 'advisors') return setSection('configuracion');
  const row = ev.target.closest('.cn-row[data-id]');
  if (row) {
    cnState.selectedId = row.dataset.id;
    renderVendorCards();
  }
});
cnTableEl.addEventListener('change', async (ev) => {
  const input = ev.target.closest('input[data-cn-ia]');
  if (!input) return;
  const v = state.vendors.find((x) => x.id === input.dataset.cnIa);
  if (!v) return;
  const on = input.checked;
  input.disabled = true;
  const { error } = await supabase.from('vendors').update({ ia_enabled: on }).eq('id', v.id);
  if (error) {
    notify(`No se pudo cambiar la IA del canal: ${error.message}`);
  } else {
    v.ia_enabled = on;
  }
  renderVendorCards();
});
// "IA mejorada" (vendors.agente_v2): memoria, antibucle y ficha. Solo el administrador lo cambia.
function cnV2Toggle(v) {
  if (!state.me.isAdmin) return v.agente_v2 ? '<span class="cn-pill is-ia" title="Memoria, antibucle y ficha del prospecto">✨ IA mejorada</span>' : '';
  return `<label class="cn-v2 ${v.agente_v2 ? 'is-on' : ''}" title="IA mejorada: memoria de la conversación, antibucle, ficha del prospecto y derivación a un asesor"><input type="checkbox" data-cn-v2="${v.id}" ${v.agente_v2 ? 'checked' : ''} /> ✨ IA mejorada</label>`;
}
cnTableEl.addEventListener('change', async (ev) => {
  const input = ev.target.closest('input[data-cn-v2]');
  if (!input) return;
  ev.stopPropagation();
  const v = state.vendors.find((x) => x.id === input.dataset.cnV2);
  if (!v) return;
  const on = input.checked;
  const msg = on
    ? `¿Activar la IA mejorada en "${v.name}"? Desde el próximo mensaje la IA usará memoria, antibucle y la ficha del prospecto. Pruébala antes en Centro IA › Laboratorio.`
    : `¿Volver a la IA anterior en "${v.name}"? Deja de usar memoria, antibucle y ficha (los datos guardados se conservan).`;
  if (!(await confirmDialog(msg))) {
    input.checked = !on;
    return;
  }
  input.disabled = true;
  const { error } = await supabase.from('vendors').update({ agente_v2: on }).eq('id', v.id);
  if (error) notify(`No se pudo cambiar: ${error.message}`);
  else {
    v.agente_v2 = on;
    toast(on ? `IA mejorada activa en ${v.name}` : `${v.name} volvió a la IA anterior`, 'ok');
  }
  renderVendorCards();
});
cnSearchEl.addEventListener('input', () => {
  cnState.search = cnSearchEl.value;
  renderVendorCards();
});
cnAgentFilterEl.addEventListener('change', () => {
  cnState.agent = cnAgentFilterEl.value;
  renderVendorCards();
});

async function deleteVendor(vendorId) {
  const v = state.vendors.find((x) => x.id === vendorId);
  if (!v) return;
  if (!await confirmDialog(`¿Eliminar el canal “${v.name}”? Se borrarán también sus prospectos y conversaciones.`)) return;

  // Canal QR: también hay que borrar la instancia en Evolution (la función borra ambos).
  try {
    if (v.channel_type === 'evolution') {
      await callEvolutionConnect({ action: 'delete', vendor_id: vendorId });
    } else {
      const { error } = await supabase.from('vendors').delete().eq('id', vendorId);
      if (error) throw new Error(error.message);
    }
  } catch (err) {
    notify(`No se pudo eliminar: ${err.message}`);
    return;
  }
  if (state.vendorId === vendorId) state.vendorId = null;
  await loadVendors();
}

// ── Render: KPIs ─────────────────────────────────────────────────────────────

function renderKpis() {
  const counts = { CALIFICADO: 0, TIBIO: 0, FRIO: 0, DESCARTADO: 0 };
  for (const p of state.prospects) {
    if (counts[p.label] !== undefined) counts[p.label]++;
  }
  document.getElementById('kpi-total').textContent = state.prospects.length;
  document.getElementById('kpi-calificado').textContent = counts.CALIFICADO;
  document.getElementById('kpi-tibio').textContent = counts.TIBIO;
  document.getElementById('kpi-frio').textContent = counts.FRIO;
  document.getElementById('kpi-descartado').textContent = counts.DESCARTADO;
}

// ── Render: tabla de prospectos ──────────────────────────────────────────────

function getFilteredSorted() {
  let rows = state.prospects;
  if (state.filter !== 'TODOS') rows = rows.filter((p) => p.label === state.filter);
  if (state.search.trim()) {
    const q = state.search.trim().toLowerCase();
    rows = rows.filter((p) => (p.nombre || '').toLowerCase().includes(q) || (p.phone || '').includes(q));
  }
  const { sortKey, sortDir } = state;
  rows = [...rows].sort((a, b) => {
    let av = a[sortKey];
    let bv = b[sortKey];
    if (av === null || av === undefined) av = sortDir === 'asc' ? Infinity : -Infinity;
    if (bv === null || bv === undefined) bv = sortDir === 'asc' ? Infinity : -Infinity;
    if (typeof av === 'string') av = av.toLowerCase();
    if (typeof bv === 'string') bv = bv.toLowerCase();
    if (av < bv) return sortDir === 'asc' ? -1 : 1;
    if (av > bv) return sortDir === 'asc' ? 1 : -1;
    return 0;
  });
  return rows;
}

function renderLeadsTable() {
  const rows = getFilteredSorted();
  if (!rows.length) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="9">Sin prospectos${state.filter !== 'TODOS' ? ' en este filtro' : ''}.</td></tr>`;
    return;
  }
  tbody.innerHTML = rows
    .map(
      (p) => `
      <tr data-id="${p.id}">
        <td><span class="lead-name"><span class="lead-avatar" style="background:${colorFor(p.id)}">${p.nombre ? escapeHtml(initials(p.nombre)) : '#'}</span>${escapeHtml(p.nombre) || '<span style="color:var(--text-dim)">Sin nombre</span>'}</span></td>
        <td>${escapeHtml(p.phone)}</td>
        <td><span class="lead-score lead-score-${p.label}">${p.score}</span></td>
        <td><span class="badge badge-${p.label}">${p.label}</span></td>
        <td><span class="lead-prio lead-prio-${escapeHtml(String(p.prioridad ?? ''))}">${escapeHtml(String(p.prioridad ?? ''))}</span></td>
        <td>${escapeHtml(p.zona) || '—'}</td>
        <td>${fmtMoney(p.presupuesto, p.presupuesto_moneda)}</td>
        <td>${escapeHtml(p.conversation_step)}</td>
        <td>${fmtDate(p.updated_at)}</td>
      </tr>`
    )
    .join('');
}

// ── Vistas de Leads: tabla, lista y kanban ───────────────────────────────────
// Los tres formatos comparten los mismos datos, filtro de temperatura y búsqueda. La elección se
// recuerda en el navegador. En el kanban, arrastrar una tarjeta cambia la etapa del lead.

const LEADS_VIEWS = ['tabla', 'lista', 'kanban'];
const LEADS_VIEW_KEY = 'wtp.leadsView';
const leadsTableWrap = document.getElementById('leads-table-wrap');
const leadsListEl = document.getElementById('leads-list');
const leadsKanbanEl = document.getElementById('leads-kanban');
const leadsViewToggle = document.getElementById('leads-view-toggle');

state.leadsView = (() => {
  try {
    const v = localStorage.getItem(LEADS_VIEW_KEY);
    return LEADS_VIEWS.includes(v) ? v : 'tabla';
  } catch {
    return 'tabla';
  }
})();

// Etapas guardadas con otro nombre (p. ej. 'perdido') caen en su columna; lo desconocido, en "Sin etapa".
function leadEtapa(p) {
  const e = p.etapa ?? '';
  if (e === 'perdido') return 'lead_perdido';
  return ETAPA_OPTIONS.some((o) => o.value === e) ? e : ''; // etapa desconocida o borrada → Nuevo
}

function leadAvatar(p) {
  return `<span class="lead-avatar" style="background:${colorFor(p.id)}">${p.nombre ? escapeHtml(initials(p.nombre)) : '#'}</span>`;
}

// Seguimiento automático por silencio: 'activo' = en la cadencia, 'nutricion' = la terminó sin responder.
function leadSeguimientoTag(p) {
  if (p.seguimiento === 'activo') return '<span class="lead-etapa" style="--tint:#0e7490" title="Inscrito solo en la cadencia por no responder">🔁 En seguimiento</span>';
  if (p.seguimiento === 'nutricion') return '<span class="lead-etapa" style="--tint:#64748b" title="Terminó el seguimiento sin responder. Se avisa si vuelve a escribir.">❄️ Nutrición</span>';
  return '';
}

function leadOrigenTag(p) {
  if (!p.origen) return '';
  const o = origenMeta(p.origen);
  return `<span class="lead-origen" style="--tint:${o.color}" title="${escapeHtml(o.label)}${p.origen_detalle ? ` · ${escapeHtml(p.origen_detalle)}` : ''}">${o.icon} ${escapeHtml(o.label)}</span>`;
}

function renderLeadsList() {
  const rows = getFilteredSorted();
  if (!rows.length) {
    leadsListEl.innerHTML = `<p class="muted" style="padding:24px;text-align:center;">Sin prospectos${state.filter !== 'TODOS' ? ' en este filtro' : ''}.</p>`;
    return;
  }
  leadsListEl.innerHTML = rows
    .map((p) => {
      const et = ETAPA_OPTIONS.find((o) => o.value === leadEtapa(p)) ?? ETAPA_OPTIONS[0];
      const meta = [p.zona, p.presupuesto ? fmtMoney(p.presupuesto, p.presupuesto_moneda) : ''].filter(Boolean).map(escapeHtml).join(' · ');
      return `
      <div class="lead-row" data-id="${p.id}">
        <div class="lead-row-main">
          ${leadAvatar(p)}
          <div class="lead-row-text">
            <div class="lead-row-name">${escapeHtml(p.nombre) || '<span style="color:var(--text-dim)">Sin nombre</span>'}</div>
            <div class="lead-row-sub">${escapeHtml(p.phone)}${meta ? ` · ${meta}` : ''}</div>
          </div>
        </div>
        <div class="lead-row-tags">
          ${leadOrigenTag(p)}${leadSeguimientoTag(p)}
          <span class="lead-etapa" style="--tint:${et.color}">${et.icon} ${escapeHtml(et.label)}</span>
          <span class="badge badge-${p.label}">${p.label}</span>
          <span class="lead-score lead-score-${p.label}">${p.score}</span>
          <span class="lead-row-date">${fmtDate(p.updated_at)}</span>
        </div>
      </div>`;
    })
    .join('');
}

function renderLeadsKanban() {
  const rows = getFilteredSorted();
  const opts = etapaOptionsFor(state.vendorId);
  const byEtapa = new Map(opts.map((o) => [o.value, []]));
  // Un lead en una columna que este canal no ve se muestra en Nuevo.
  for (const p of rows) (byEtapa.get(leadEtapa(p)) ?? byEtapa.get('')).push(p);

  leadsKanbanEl.innerHTML = opts.map((o) => {
    const list = byEtapa.get(o.value);
    const cards = list
      .map((p) => {
        const meta = [p.zona, p.presupuesto ? fmtMoney(p.presupuesto, p.presupuesto_moneda) : ''].filter(Boolean).map(escapeHtml).join(' · ');
        return `
        <div class="kanban-card" draggable="true" data-id="${p.id}">
          <div class="kanban-card-top">${leadAvatar(p)}<div class="kanban-card-name">${escapeHtml(p.nombre) || escapeHtml(p.phone)}</div>
            <span class="lead-score lead-score-${p.label}">${p.score}</span></div>
          <div class="kanban-card-sub">${p.nombre ? `${escapeHtml(p.phone)}` : ''}${meta ? `${p.nombre ? ' · ' : ''}${meta}` : ''}</div>
          <div class="kanban-card-tags">${leadOrigenTag(p)}${leadSeguimientoTag(p)}<span class="badge badge-${p.label}">${p.label}</span></div>
          <div class="kanban-card-date">${fmtDate(p.updated_at)}</div>
        </div>`;
      })
      .join('');
    return `
      <div class="kanban-col" data-etapa="${o.value}">
        <div class="kanban-col-head" style="--tint:${o.color}"><span>${o.icon} ${escapeHtml(o.label)}</span><span class="kanban-count">${list.length}</span></div>
        <div class="kanban-col-body">${cards || '<div class="kanban-empty">Arrastra un lead aquí</div>'}</div>
      </div>`;
  }).join('');
}

function renderTable() {
  const view = state.leadsView;
  leadsTableWrap.hidden = view !== 'tabla';
  leadsListEl.hidden = view !== 'lista';
  leadsKanbanEl.hidden = view !== 'kanban';
  leadsViewToggle.querySelectorAll('[data-leads-view]').forEach((b) => b.classList.toggle('is-active', b.dataset.leadsView === view));
  if (view === 'lista') renderLeadsList();
  else if (view === 'kanban') renderLeadsKanban();
  else renderLeadsTable();
}

async function moveLeadToEtapa(id, etapa) {
  const p = state.prospects.find((x) => x.id === id);
  if (!p || leadEtapa(p) === etapa) return;
  const prev = p.etapa;
  p.etapa = etapa || null;
  renderTable();
  const { error } = await supabase.from('prospects').update({ etapa: etapa || null }).eq('id', id);
  if (error) {
    p.etapa = prev;
    renderTable();
    notify(`No se pudo mover el lead: ${error.message}`);
  }
}

leadsViewToggle.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-leads-view]');
  if (!btn) return;
  state.leadsView = btn.dataset.leadsView;
  try {
    localStorage.setItem(LEADS_VIEW_KEY, state.leadsView);
  } catch {
    /* sin almacenamiento: la elección vale solo para esta sesión */
  }
  renderTable();
});

leadsListEl.addEventListener('click', (ev) => {
  const row = ev.target.closest('.lead-row[data-id]');
  if (row) openDrawer(row.dataset.id);
});

let kanbanDragId = null;
leadsKanbanEl.addEventListener('click', (ev) => {
  const card = ev.target.closest('.kanban-card[data-id]');
  if (card) openDrawer(card.dataset.id);
});
leadsKanbanEl.addEventListener('dragstart', (ev) => {
  const card = ev.target.closest('.kanban-card');
  if (!card) return;
  kanbanDragId = card.dataset.id;
  ev.dataTransfer.effectAllowed = 'move';
  ev.dataTransfer.setData('text/plain', kanbanDragId);
  card.classList.add('is-dragging');
});
leadsKanbanEl.addEventListener('dragend', () => {
  kanbanDragId = null;
  leadsKanbanEl.querySelectorAll('.is-dragging, .is-over').forEach((el) => el.classList.remove('is-dragging', 'is-over'));
});
leadsKanbanEl.addEventListener('dragover', (ev) => {
  const col = ev.target.closest('.kanban-col');
  if (!col || !kanbanDragId) return;
  ev.preventDefault();
  leadsKanbanEl.querySelectorAll('.is-over').forEach((el) => el !== col && el.classList.remove('is-over'));
  col.classList.add('is-over');
});
leadsKanbanEl.addEventListener('drop', (ev) => {
  const col = ev.target.closest('.kanban-col');
  if (!col || !kanbanDragId) return;
  ev.preventDefault();
  const id = kanbanDragId;
  kanbanDragId = null;
  moveLeadToEtapa(id, col.dataset.etapa);
});

// ── Columnas del tablero (pipeline_stages) ──────────────────────────────────
// Las del sistema se pueden renombrar, recolorear y reordenar; las propias, además, borrar.
// Solo el administrador de la empresa las edita (lo exige el RLS).

async function loadStages() {
  const { data, error } = await supabase.from('pipeline_stages').select('*').order('position');
  if (error) {
    console.error('Error cargando etapas:', error.message);
    return;
  }
  state.stages = data?.length ? data : DEFAULT_STAGES.map((st, i) => ({ ...st, position: (i + 1) * 10 }));
  ETAPA_OPTIONS = state.stages.map(stageToOption);
  const btn = document.getElementById('leads-stages-btn');
  if (btn) btn.hidden = !state.me?.isAdmin || !data?.length;
}

const stagesOverlay = document.getElementById('stages-overlay');
const stagesListEl = document.getElementById('stages-list');
const stagesStatusEl = document.getElementById('stages-status');
let stagesDraft = [];

function renderStagesDraft() {
  stagesListEl.innerHTML = stagesDraft
    .map(
      (st, i) => `
    <div class="stage-row" data-i="${i}">
      <div class="stage-move">
        <button type="button" class="btn-icon" data-stage-act="up" ${i === 0 ? 'disabled' : ''} aria-label="Subir">▲</button>
        <button type="button" class="btn-icon" data-stage-act="down" ${i === stagesDraft.length - 1 ? 'disabled' : ''} aria-label="Bajar">▼</button>
      </div>
      <input type="text" class="stage-icon" data-field="icon" maxlength="8" value="${escapeHtml(st.icon)}" aria-label="Ícono" />
      <input type="text" class="stage-label" data-field="label" maxlength="40" value="${escapeHtml(st.label)}" aria-label="Nombre" />
      <input type="color" class="stage-color" data-field="color" value="${escapeHtml(st.color)}" aria-label="Color" />
      ${stageChannelsControl(st, i)}
      ${st.is_system
        ? `<span class="stage-tag" title="${STAGE_AUTO_HINT[st.key] ?? 'Etapa del sistema'}">${STAGE_AUTO_HINT[st.key] ? '⚡ automática' : 'sistema'}</span>`
        : '<button type="button" class="btn-icon stage-del" data-stage-act="delete" title="Eliminar columna" aria-label="Eliminar columna">🗑</button>'}
    </div>`
    )
    .join('');
}

// Canales donde se ve cada columna. Se guarda la lista más corta: "solo estos" o "todos menos estos",
// para que un canal nuevo vea las columnas generales y no las de un canal específico.
function stageVisibleSet(st) {
  return new Set(state.vendors.filter((v) => visibleForVendor(st, v.id)).map((v) => v.id));
}
function stageChannelsControl(st, i) {
  if (state.vendors.length < 2) return '';
  const visible = st._visible ?? stageVisibleSet(st);
  const label = visible.size === state.vendors.length ? 'Todos los canales' : visible.size === 0 ? 'Ningún canal' : `${visible.size} de ${state.vendors.length} canales`;
  return `<details class="stage-ch"><summary>${label}${st.auto_cita ? ' · 📅 recibe citas' : ''}</summary>${state.vendors
    .map((v) => `<label><input type="checkbox" data-stage-ch="${i}" value="${v.id}" ${visible.has(v.id) ? 'checked' : ''} /> ${escapeHtml(v.name)}</label>`)
    .join('')}</details>`;
}
function stageVisibilityColumns(st) {
  const visible = st._visible ?? stageVisibleSet(st);
  const all = state.vendors.map((v) => v.id);
  const shown = all.filter((id) => visible.has(id));
  const hidden = all.filter((id) => !visible.has(id));
  if (!hidden.length) return { vendor_ids: [], hidden_vendor_ids: [] };
  return shown.length <= hidden.length ? { vendor_ids: shown, hidden_vendor_ids: [] } : { vendor_ids: [], hidden_vendor_ids: hidden };
}

const STAGE_AUTO_HINT = {
  nuevo: 'Aquí entran los leads nuevos',
  calificado: 'El lead llega solo cuando la IA lo califica',
  cita_agendada: 'El lead llega solo cuando se agenda una cita',
  cotizado: 'El lead llega solo cuando la IA le da un cálculo para lo que eligió',
  negociacion: 'El lead llega solo cuando pide separar un lote o negociar',
  seguimiento: 'El lead llega solo cuando deja de contestar (seguimiento automático)',
  nutricion: 'El lead llega solo cuando termina el seguimiento sin responder',
};

function openStagesModal() {
  stagesDraft = state.stages.map((st) => ({ ...st }));
  renderStagesDraft();
  stagesStatusEl.textContent = '';
  stagesStatusEl.className = 'settings-status';
  stagesOverlay.hidden = false;
}
const closeStagesModal = () => (stagesOverlay.hidden = true);

document.getElementById('leads-stages-btn')?.addEventListener('click', openStagesModal);
document.getElementById('stages-close')?.addEventListener('click', closeStagesModal);
document.getElementById('stages-cancel')?.addEventListener('click', closeStagesModal);
stagesOverlay?.addEventListener('click', (ev) => ev.target === stagesOverlay && closeStagesModal());

stagesListEl?.addEventListener('change', (ev) => {
  const cb = ev.target.closest('[data-stage-ch]');
  if (!cb) return;
  const st = stagesDraft[Number(cb.dataset.stageCh)];
  st._visible = st._visible ?? stageVisibleSet(st);
  if (cb.checked) st._visible.add(cb.value);
  else st._visible.delete(cb.value);
  const summary = cb.closest('details').querySelector('summary');
  const n = st._visible.size;
  summary.textContent = (n === state.vendors.length ? 'Todos los canales' : n === 0 ? 'Ningún canal' : `${n} de ${state.vendors.length} canales`) + (st.auto_cita ? ' · 📅 recibe citas' : '');
});
stagesListEl?.addEventListener('input', (ev) => {
  const row = ev.target.closest('.stage-row');
  const field = ev.target.dataset.field;
  if (row && field) stagesDraft[Number(row.dataset.i)][field] = ev.target.value;
});
stagesListEl?.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-stage-act]');
  const row = ev.target.closest('.stage-row');
  if (!btn || !row) return;
  const i = Number(row.dataset.i);
  const act = btn.dataset.stageAct;
  if (act === 'up' && i > 0) [stagesDraft[i - 1], stagesDraft[i]] = [stagesDraft[i], stagesDraft[i - 1]];
  else if (act === 'down' && i < stagesDraft.length - 1) [stagesDraft[i + 1], stagesDraft[i]] = [stagesDraft[i], stagesDraft[i + 1]];
  else if (act === 'delete') {
    const st = stagesDraft[i];
    const n = state.prospects.filter((p) => p.etapa && p.etapa === st.key).length;
    if (st.id && !(await confirmDialog(`¿Eliminar la columna "${st.label}"?${n ? ` Sus leads (${n} en este canal) vuelven a Nuevo.` : ''}`))) return;
    stagesDraft.splice(i, 1);
  }
  renderStagesDraft();
});
document.getElementById('stages-add')?.addEventListener('click', () => {
  stagesDraft.push({ label: 'Nueva columna', icon: '🏷️', color: '#6b7280', is_system: false });
  renderStagesDraft();
  stagesListEl.querySelector('.stage-row:last-child .stage-label')?.select();
});

document.getElementById('stages-save')?.addEventListener('click', async () => {
  if (stagesDraft.some((st) => !st.label.trim())) {
    stagesStatusEl.textContent = 'Todas las columnas necesitan un nombre.';
    stagesStatusEl.className = 'settings-status err';
    return;
  }
  stagesStatusEl.textContent = 'Guardando…';
  stagesStatusEl.className = 'settings-status';
  const keep = new Set(stagesDraft.filter((st) => st.id).map((st) => st.id));
  const removed = state.stages.filter((st) => !st.is_system && !keep.has(st.id));
  const ops = [
    ...removed.map((st) => supabase.from('pipeline_stages').delete().eq('id', st.id)),
    ...stagesDraft.map((st, i) => {
      const row = { label: st.label.trim(), icon: (st.icon || '🏷️').trim(), color: st.color, position: (i + 1) * 10, ...stageVisibilityColumns(st) };
      return st.id ? supabase.from('pipeline_stages').update(row).eq('id', st.id) : supabase.from('pipeline_stages').insert(row);
    }),
  ];
  const results = await Promise.all(ops);
  const failed = results.find((r) => r.error);
  await loadStages();
  if (failed) {
    stagesStatusEl.textContent = `Error: ${failed.error.message}`;
    stagesStatusEl.className = 'settings-status err';
    stagesDraft = state.stages.map((st) => ({ ...st }));
    renderStagesDraft();
    return;
  }
  if (removed.length) await loadProspects();
  renderTable();
  closeStagesModal();
  notify('Columnas guardadas ✓');
});

// ── Exportar leads a CSV ─────────────────────────────────────────────────────
// Descarga los leads que el usuario puede ver (las políticas recortan por empresa y por asesor),
// del canal abierto o de todos, y de todas las etapas o solo las elegidas.

const exportOverlay = document.getElementById('leads-export-overlay');
const exportScopeEl = document.getElementById('export-scope');
const exportEtapasEl = document.getElementById('export-etapas');
const exportStatusEl = document.getElementById('export-status');
const exportGoBtn = document.getElementById('leads-export-go');
const exportState = { rows: [], scope: 'canal', etapas: new Set() };

const exportScoped = () => exportState.rows.filter((r) => exportState.scope === 'todos' || r.vendor_id === state.vendorId);

function renderExportOptions() {
  const scoped = exportScoped();
  const counts = new Map(ETAPA_OPTIONS.map((o) => [o.value, 0]));
  for (const r of scoped) counts.set(leadEtapa(r), counts.get(leadEtapa(r)) + 1);
  const vendor = state.vendors.find((v) => v.id === state.vendorId);

  exportScopeEl.innerHTML = `
    <label><input type="radio" name="export-scope" value="canal" ${exportState.scope === 'canal' ? 'checked' : ''} ${state.vendorId ? '' : 'disabled'} /> Solo este canal${vendor ? ` (${escapeHtml(vendor.name)})` : ''}</label>
    <label><input type="radio" name="export-scope" value="todos" ${exportState.scope === 'todos' ? 'checked' : ''} /> Todos los canales</label>`;

  const all = ETAPA_OPTIONS.every((o) => exportState.etapas.has(o.value));
  exportEtapasEl.innerHTML =
    `<label><input type="checkbox" data-export-all ${all ? 'checked' : ''} /> <b>Todas las etapas</b> <span class="muted">(${scoped.length})</span></label>` +
    ETAPA_OPTIONS.map(
      (o) => `<label><input type="checkbox" data-export-etapa="${o.value}" ${exportState.etapas.has(o.value) ? 'checked' : ''} /> ${o.icon} ${escapeHtml(o.label)} <span class="muted">(${counts.get(o.value)})</span></label>`
    ).join('');

  const n = scoped.filter((r) => exportState.etapas.has(leadEtapa(r))).length;
  exportGoBtn.textContent = `Exportar ${n} lead${n === 1 ? '' : 's'}`;
  exportGoBtn.disabled = n === 0;
}

async function openLeadsExport() {
  exportState.scope = state.vendorId ? 'canal' : 'todos';
  exportState.etapas = new Set(ETAPA_OPTIONS.map((o) => o.value));
  exportState.rows = [];
  exportStatusEl.textContent = 'Cargando leads…';
  exportGoBtn.disabled = true;
  exportOverlay.hidden = false;
  const { data, error } = await supabase.from('prospect_inbox').select('*').order('updated_at', { ascending: false });
  if (error) {
    exportStatusEl.textContent = `Error: ${error.message}`;
    exportStatusEl.className = 'settings-status err';
    return;
  }
  // La ficha (memoria y campos del rubro) no está en la vista prospect_inbox: se trae aparte.
  const { data: extra } = await supabase.from('prospects').select('id, memoria, custom_field_values').limit(10000);
  const byId = new Map((extra ?? []).map((x) => [x.id, x]));
  exportState.rows = (data ?? []).map((r) => ({ ...r, ...(byId.get(r.id) ?? {}) }));
  exportStatusEl.textContent = '';
  exportStatusEl.className = 'settings-status';
  renderExportOptions();
}

// Una celda que empieza con = + - @ se abriría como fórmula en Excel; se neutraliza con un apóstrofo.
const csvCell = (v) => {
  let t = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(t) && !/^\+?\d[\d\s().-]*$/.test(t)) t = `'${t}`;
  return /[",\n\r;]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const limaStamp = (iso) => (iso ? new Date(iso).toLocaleString('sv-SE', { timeZone: 'America/Lima' }).slice(0, 16) : '');

function downloadLeadsCsv() {
  const rows = exportScoped().filter((r) => exportState.etapas.has(leadEtapa(r)));
  const fields = state.customFields;
  const header = ['Nombre', 'Teléfono', 'Canal', 'Asesor', 'Etapa', 'Temperatura', 'Score', 'Prioridad', 'Origen', 'Detalle del origen', 'Zona', 'Presupuesto', 'Moneda', 'Operación', 'Inmueble', 'Paso', 'Etiquetas', 'Notas', 'Creado', 'Actualizado',
    'Intención', 'Siguiente acción', 'Cita', 'Material enviado', ...fields.map((f) => f.name)];
  const lines = rows.map((r) =>
    [
      r.nombre, r.phone, r.vendor_name, r.handled_by_name,
      (ETAPA_OPTIONS.find((o) => o.value === leadEtapa(r)) ?? ETAPA_OPTIONS[0]).label,
      r.label, r.score, r.prioridad, r.origen ? origenMeta(r.origen).label : '', r.origen_detalle,
      r.zona, r.presupuesto, r.presupuesto != null ? r.presupuesto_moneda : '', r.tipo_operacion, r.tipo_inmueble,
      r.conversation_step, (r.etiquetas ?? []).join(' | '), r.notas, limaStamp(r.created_at), limaStamp(r.updated_at),
      r.memoria?.intencion, r.memoria?.proxima_accion,
      [r.memoria?.cita?.tipo, r.memoria?.cita?.fecha, r.memoria?.cita?.hora].filter(Boolean).join(' · '),
      Object.entries(r.memoria?.enviado ?? {}).filter(([, v]) => v === true).map(([k]) => ENVIADO_LABEL[k] ?? k).join(' | '),
      ...fields.map((f) => {
        const v = r.custom_field_values?.[f.id];
        return Array.isArray(v) ? v.join(' | ') : typeof v === 'boolean' ? (v ? 'Sí' : 'No') : v;
      }),
    ]
      .map(csvCell)
      .join(',')
  );
  // BOM para que Excel respete los acentos.
  const blob = new Blob(['\ufeff' + [header.map(csvCell).join(','), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const vendor = state.vendors.find((v) => v.id === state.vendorId);
  const scopeName = exportState.scope === 'canal' && vendor ? vendor.name : 'todos-los-canales';
  const slug = scopeName.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `leads-${slug}-${limaToday()}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  exportOverlay.hidden = true;
}

document.getElementById('leads-export-btn').addEventListener('click', openLeadsExport);
document.getElementById('leads-export-close').addEventListener('click', () => (exportOverlay.hidden = true));
document.getElementById('leads-export-cancel').addEventListener('click', () => (exportOverlay.hidden = true));
exportOverlay.addEventListener('click', (ev) => {
  if (ev.target === exportOverlay) exportOverlay.hidden = true;
});
exportOverlay.addEventListener('change', (ev) => {
  const t = ev.target;
  if (t.name === 'export-scope') exportState.scope = t.value;
  else if (t.matches('[data-export-all]')) exportState.etapas = new Set(t.checked ? ETAPA_OPTIONS.map((o) => o.value) : []);
  else if (t.matches('[data-export-etapa]')) {
    if (t.checked) exportState.etapas.add(t.dataset.exportEtapa);
    else exportState.etapas.delete(t.dataset.exportEtapa);
  } else return;
  renderExportOptions();
});
exportGoBtn.addEventListener('click', downloadLeadsCsv);

// ── Drawer: detalle + conversación ──────────────────────────────────────────

async function openDrawer(prospectOrId) {
  const p = typeof prospectOrId === 'string' ? state.prospects.find((x) => x.id === prospectOrId) : prospectOrId;
  if (!p) return;
  state.activeProspectId = p.id;
  state.activeDrawerProspect = p;

  drawerName.textContent = p.nombre || p.phone;
  prospectFacts.innerHTML = [
    ['Teléfono', p.phone],
    ['Operación', p.tipo_operacion ?? '—'],
    ['Zona', p.zona ?? '—'],
    ['Presupuesto', fmtMoney(p.presupuesto, p.presupuesto_moneda)],
    ['Inmueble', p.tipo_inmueble ?? '—'],
    ['Horizonte', p.horizonte_meses ? `${p.horizonte_meses} meses` : '—'],
    ['¿Tiene fondos?', p.tiene_fondos === null ? '—' : p.tiene_fondos ? 'Sí' : 'No'],
    ['¿Es decisor?', p.es_decisor ? 'Sí' : 'No'],
    ['Score', `${p.score}/100`],
    ['Paso', p.conversation_step],
  ]
    .map(([label, value]) => `<div class="fact-label">${label}</div><div class="fact-value">${escapeHtml(value)}</div>`)
    .join('');

  manageForm.elements['etapa'].innerHTML = [...new Map([...etapaOptionsFor(p.vendor_id), ETAPA_OPTIONS.find((o) => o.value === leadEtapa(p))].filter(Boolean).map((o) => [o.value, o])).values()].map((o) => `<option value="${escapeHtml(o.value)}">${o.icon} ${escapeHtml(o.label)}</option>`).join('');
  manageForm.elements['etapa'].value = leadEtapa(p);
  manageForm.elements['etiquetas'].value = (p.etiquetas ?? []).join(', ');
  manageForm.elements['estado_conversacion'].value = p.estado_conversacion ?? 'activo';
  manageForm.elements['handled_by_agent_id'].value = p.handled_by_agent_id ?? '';
  manageStatus.textContent = '';
  manageStatus.className = 'settings-status';

  messagesThread.innerHTML = '<p style="color:var(--text-dim);font-size:13px;">Cargando conversación…</p>';
  drawerOverlay.hidden = false;

  const messages = await loadMessages(p.id);
  renderThread(messages);
  subscribeThread(p.id);
}

async function saveManage(ev) {
  ev.preventDefault();
  const p = state.activeDrawerProspect;
  if (!p) return;
  const fd = new FormData(manageForm);
  const etiquetas = (fd.get('etiquetas') || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);

  manageStatus.textContent = 'Guardando…';
  manageStatus.className = 'settings-status';

  const { error } = await supabase
    .from('prospects')
    .update({
      etapa: fd.get('etapa')?.toString().trim() || null,
      etiquetas,
      estado_conversacion: fd.get('estado_conversacion'),
      handled_by_agent_id: fd.get('handled_by_agent_id') || null,
    })
    .eq('id', p.id);

  if (error) {
    manageStatus.textContent = `Error: ${error.message}`;
    manageStatus.className = 'settings-status err';
    return;
  }

  manageStatus.textContent = 'Guardado ✓';
  manageStatus.className = 'settings-status ok';
  if (state.inboxRows.length) await loadInbox();
  if (state.prospects.length) await loadProspects();
}

manageForm.addEventListener('submit', saveManage);

function renderThread(messages) {
  if (!messages.length) {
    messagesThread.innerHTML = '<p style="color:var(--text-dim);font-size:13px;">Sin mensajes todavía.</p>';
    return;
  }
  messagesThread.innerHTML = messages
    .map((m) => `<div class="bubble bubble-${m.role}">${escapeHtml(m.content)}</div>`)
    .join('');
  messagesThread.scrollTop = messagesThread.scrollHeight;
}

function closeDrawer() {
  drawerOverlay.hidden = true;
  state.activeProspectId = null;
  state.activeDrawerProspect = null;
  if (state.threadChannel) {
    supabase.removeChannel(state.threadChannel);
    state.threadChannel = null;
  }
}

// ── Realtime ─────────────────────────────────────────────────────────────────

function subscribeVendor(vendorId) {
  if (state.channel) supabase.removeChannel(state.channel);
  state.channel = supabase
    .channel(`prospects-${vendorId}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'prospects', filter: `vendor_id=eq.${vendorId}` },
      () => loadProspects()
    )
    .subscribe();
}

function subscribeThread(prospectId) {
  if (state.threadChannel) supabase.removeChannel(state.threadChannel);
  state.threadChannel = supabase
    .channel(`messages-${prospectId}`)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'messages', filter: `prospect_id=eq.${prospectId}` },
      async () => {
        const messages = await loadMessages(prospectId);
        renderThread(messages);
      }
    )
    .subscribe();
}

// ── Chat de canal (3 paneles: contactos | conversación | info del cliente) ───

async function loadChannel(vendorId) {
  closeChannelThread();
  state.channelVendorId = vendorId;
  state.channelTab = 'chats';
  state.channelSearch = '';
  channelSearchInput.value = '';
  document.querySelectorAll('.channel-list-tabs .chip').forEach((c) => c.classList.toggle('is-active', c.dataset.channelTab === 'chats'));

  channelContactsEl.innerHTML = '<p class="muted" style="padding:16px;">Cargando…</p>';
  await refreshChannelProspects(vendorId);
  subscribeChannelProspects(vendorId);
}

// A diferencia de loadChannel, esto NO reinicia pestaña/búsqueda ni cierra la
// conversación abierta — lo usa el listener de Realtime en cada cambio (etapa,
// ia_enabled, nuevo mensaje que toca updated_at, etc.) para no interrumpir al
// usuario a mitad de una edición.
async function refreshChannelProspects(vendorId) {
  const { data, error } = await supabase
    .from('prospects')
    .select('*')
    .eq('vendor_id', vendorId)
    .order('updated_at', { ascending: false });

  if (error) {
    console.error('Error cargando chats del canal:', error.message);
    channelContactsEl.innerHTML = '<p class="muted" style="padding:16px;">Error cargando conversaciones.</p>';
    return;
  }

  state.channelProspects = data ?? [];
  renderChannelContacts();

  if (state.channelActiveProspectId) {
    const p = state.channelProspects.find((x) => x.id === state.channelActiveProspectId);
    if (p) {
      setPerfilChip(p.perfil);
      setEtapaChip(p.etapa);
      setIaPauseUI(p);
      renderFicha(p);
      setIaToggleUI(p.ia_enabled);
      setEstadoPill(p.estado_conversacion);
      setTempMeter(p.score, p.label);
      state.ciCalif = {
        necesidad: p.calif_necesidad ?? null,
        inversion: p.calif_inversion ?? null,
        urgencia: p.calif_urgencia ?? null,
        autoridad: p.calif_autoridad ?? null,
      };
      setAllCalifUI();
      state.ciCustomValues = { ...(p.custom_field_values ?? {}) };
      renderCustomFields();
    }
  }
}

function getFilteredChannelProspects() {
  let rows = state.channelProspects;
  rows = rows.filter((r) => (state.channelTab === 'chats' ? r.estado_conversacion === 'activo' : r.estado_conversacion !== 'activo'));
  if (state.channelSearch.trim()) {
    const q = state.channelSearch.trim().toLowerCase();
    rows = rows.filter((r) => (r.nombre || '').toLowerCase().includes(q) || (r.phone || '').includes(q));
  }
  return rows;
}

function renderChannelContacts() {
  const rows = getFilteredChannelProspects();
  if (!rows.length) {
    channelContactsEl.innerHTML = '<p class="muted" style="padding:16px;">Sin conversaciones para este filtro.</p>';
    return;
  }
  channelContactsEl.innerHTML = rows
    .map((r) => {
      const name = r.nombre || r.phone;
      const tags = [
        r.etapa ? `<span class="tag-pill tag-etapa">${escapeHtml(etapaLabel(r.etapa))}</span>` : '',
        `<span class="tag-pill tag-${r.estado_conversacion}">${escapeHtml(r.estado_conversacion)}</span>`,
      ].join('');
      return `
      <div class="channel-contact-row ${r.id === state.channelActiveProspectId ? 'is-active' : ''}" data-id="${r.id}">
        <div class="avatar" style="background:${colorFor(r.phone)}">${initials(name)}</div>
        <div class="channel-contact-main">
          <div class="channel-contact-top">
            <span class="channel-contact-name">${escapeHtml(name)}</span>
            <span class="channel-contact-date">${fmtDate(r.updated_at)}</span>
          </div>
          <div class="channel-contact-preview">Score ${r.score ?? 0} · ${escapeHtml(r.conversation_step ?? '')}</div>
          <div class="channel-contact-tags">${tags}</div>
        </div>
      </div>`;
    })
    .join('');
}

async function openChannelProspect(prospectId) {
  const p = state.channelProspects.find((x) => x.id === prospectId);
  if (!p) return;
  state.channelActiveProspectId = prospectId;
  renderChannelContacts();

  channelThreadEmptyEl.hidden = true;
  channelThreadEl.hidden = false;
  channelInfoPane.hidden = false;

  const name = p.nombre || p.phone;
  ctAvatar.textContent = initials(name);
  ctAvatar.style.background = colorFor(p.phone);
  ctName.textContent = name;
  ctPhone.textContent = `📞 +${p.phone}`;
  ctPhone.hidden = false;
  setPerfilChip(p.perfil);
  setEtapaChip(p.etapa);
  setOrigenChip(p.origen);
  ciOrigenDetalle.value = p.origen_detalle ?? '';
  setIaToggleUI(p.ia_enabled);
  setIaPauseUI(p);
  closeCtDropdowns();

  setEstadoPill(p.estado_conversacion);
  document.getElementById('ci-agenda-btn').hidden = !sectionEnabled('agenda') || !can('agenda.manage');
  document.getElementById('ci-auto-btn').hidden = !sectionEnabled('automatizacion') || !can('messaging.manage_automations');
  setTempMeter(p.score, p.label);
  ciAgent.value = p.handled_by_agent_id ?? '';
  state.ciTags = (p.etiquetas ?? []).slice();
  renderCiTags();
  state.ciCalif = {
    necesidad: p.calif_necesidad ?? null,
    inversion: p.calif_inversion ?? null,
    urgencia: p.calif_urgencia ?? null,
    autoridad: p.calif_autoridad ?? null,
  };
  setAllCalifUI();
  state.ciCustomValues = { ...(p.custom_field_values ?? {}) };
  renderCustomFields();
  ciZona.value = p.zona ?? '';
  ciPresupuesto.value = p.presupuesto ?? '';
  ciNotas.value = p.notas ?? '';
  renderFicha(p);
  renderCiResumen(p);
  loadCiTasks(p.id);
  loadCiLinks(p.id);
  ciStatus.textContent = '';
  ciStatus.className = 'settings-status';

  channelThreadBodyEl.innerHTML = '<p class="muted">Cargando conversación…</p>';
  const messages = await loadMessages(prospectId);
  renderChannelThread(messages);
  subscribeChannelThread(prospectId);
}

// ── Resumen IA y tareas del lead (ficha del chat) ───────────────────────────
// El resumen lo escribe la Edge Function lead-summary; las tareas de sistema las crean triggers
// (lead calificado, sin respuesta, reactivado, cita). Ver migración 20261130100000.

const ciResumenEl = document.getElementById('ci-resumen');
const ciResumenAtEl = document.getElementById('ci-resumen-at');
const ciResumenBtn = document.getElementById('ci-resumen-btn');
const ciTasksListEl = document.getElementById('ci-tasks-list');
const ciTasksCountEl = document.getElementById('ci-tasks-count');
const ciTaskTitle = document.getElementById('ci-task-title');
const ciTaskDue = document.getElementById('ci-task-due');

const TASK_KIND_ICON = { manual: '📝', calificado: '🔥', silencio: '📞', reactivado: '🔔', cita: '🏠', reconfirmar: '⚠️', asistencia: '❓', no_asistio: '🚫', interes: '👀', revisar_ia: '🤖', derivado: '🙋' };

function renderCiResumen(p) {
  const text = p?.resumen_ia ?? '';
  ciResumenEl.textContent = text || 'Sin resumen todavía. Se genera solo cuando el lead queda calificado o agenda una cita, o pídelo con "Actualizar".';
  ciResumenEl.classList.toggle('muted', !text);
  ciResumenAtEl.textContent = p?.resumen_ia_at ? `Actualizado ${agTimeAgo(p.resumen_ia_at)}` : '';
}

ciResumenBtn?.addEventListener('click', async () => {
  const id = state.channelActiveProspectId;
  if (!id) return;
  ciResumenBtn.disabled = true;
  ciResumenBtn.textContent = 'Generando…';
  try {
    const res = await fetch(`${FUNCTIONS_URL}/lead-summary`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ prospect_id: id }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Error ${res.status}`);
    const p = state.channelProspects.find((x) => x.id === id);
    if (p) Object.assign(p, body);
    if (state.channelActiveProspectId === id) renderCiResumen(p ?? body);
  } catch (e) {
    notify(`No se pudo generar el resumen: ${e.message}`);
  } finally {
    ciResumenBtn.disabled = false;
    ciResumenBtn.textContent = '↻ Actualizar';
  }
});

function fmtTaskDue(ts) {
  const d = new Date(ts);
  const overdue = d.getTime() < Date.now() && !sameDay(d, new Date());
  const label = sameDay(d, new Date())
    ? `Hoy ${agTime(ts)}`
    : d.toLocaleDateString('es-PE', { weekday: 'short', day: 'numeric', month: 'short' }) + ` ${agTime(ts)}`;
  return { label, overdue };
}

function taskItemHtml(t, { leadName } = {}) {
  const due = fmtTaskDue(t.due_at);
  return `<div class="task-item${t.status === 'hecha' ? ' is-done' : ''}" data-task="${t.id}">
    <button type="button" class="task-check" data-task-act="toggle" aria-label="${t.status === 'hecha' ? 'Marcar como pendiente' : 'Marcar como hecha'}">${t.status === 'hecha' ? '✓' : ''}</button>
    <div class="task-body">
      <b>${TASK_KIND_ICON[t.kind] ?? '📝'} ${escapeHtml(t.title)}</b>
      ${leadName ? `<small>${escapeHtml(leadName)}</small>` : ''}
      ${t.detail ? `<small class="muted">${escapeHtml(t.detail)}</small>` : ''}
      <small class="task-due${due.overdue && t.status === 'pendiente' ? ' is-overdue' : ''}">${escapeHtml(due.label)}</small>
    </div>
    ${t.source === 'manual' ? '<button type="button" class="btn-icon task-del" data-task-act="delete" title="Eliminar" aria-label="Eliminar">✕</button>' : '<button type="button" class="btn-icon task-del" data-task-act="dismiss" title="Descartar" aria-label="Descartar">✕</button>'}
  </div>`;
}

async function loadCiTasks(prospectId) {
  ciTasksListEl.innerHTML = '<p class="muted" style="margin:0;">Cargando…</p>';
  const { data, error } = await supabase
    .from('tasks')
    .select('*')
    .eq('prospect_id', prospectId)
    .neq('status', 'descartada')
    .order('status', { ascending: false }) // 'pendiente' antes que 'hecha'
    .order('due_at');
  if (state.channelActiveProspectId !== prospectId) return;
  if (error) {
    ciTasksListEl.innerHTML = `<p class="muted" style="margin:0;">No se pudieron cargar: ${escapeHtml(error.message)}</p>`;
    return;
  }
  const rows = (data ?? []).filter((t) => t.status === 'pendiente' || Date.now() - new Date(t.done_at).getTime() < 7 * 86400000);
  const pending = rows.filter((t) => t.status === 'pendiente').length;
  ciTasksCountEl.textContent = pending;
  ciTasksCountEl.hidden = !pending;
  ciTasksListEl.innerHTML = rows.length ? rows.map((t) => taskItemHtml(t)).join('') : '<p class="muted" style="margin:0;">Sin tareas pendientes.</p>';
}

// Acciones comunes de una tarea (ficha y Agenda). Devuelve true si cambió algo.
async function onTaskAction(ev) {
  const btn = ev.target.closest('[data-task-act]');
  const item = ev.target.closest('[data-task]');
  if (!btn || !item) return false;
  const id = item.dataset.task;
  const act = btn.dataset.taskAct;
  let error;
  if (act === 'toggle') {
    const done = item.classList.contains('is-done');
    ({ error } = await supabase.from('tasks').update({ status: done ? 'pendiente' : 'hecha' }).eq('id', id));
  } else if (act === 'dismiss') {
    ({ error } = await supabase.from('tasks').update({ status: 'descartada' }).eq('id', id));
  } else if (act === 'delete') {
    if (!(await confirmDialog('¿Eliminar esta tarea?'))) return false;
    ({ error } = await supabase.from('tasks').delete().eq('id', id));
  }
  if (error) {
    notify(`No se pudo actualizar la tarea: ${error.message}`);
    return false;
  }
  return true;
}

ciTasksListEl?.addEventListener('click', async (ev) => {
  if (await onTaskAction(ev)) loadCiTasks(state.channelActiveProspectId);
});

document.getElementById('ci-task-add-btn')?.addEventListener('click', async () => {
  const id = state.channelActiveProspectId;
  const title = ciTaskTitle.value.trim();
  if (!id || !title) return ciTaskTitle.focus();
  const p = state.channelProspects.find((x) => x.id === id);
  const due = ciTaskDue.value ? new Date(ciTaskDue.value) : new Date();
  const { error } = await supabase.from('tasks').insert({
    prospect_id: id,
    title,
    due_at: due.toISOString(),
    agent_id: state.me.agent?.id ?? p?.handled_by_agent_id ?? null,
  });
  if (error) return notify(`No se pudo crear la tarea: ${error.message}`);
  ciTaskTitle.value = '';
  ciTaskDue.value = '';
  loadCiTasks(id);
});
ciTaskTitle?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    document.getElementById('ci-task-add-btn').click();
  }
});

// ── Fichas con seguimiento (tracked_links) ──────────────────────────────────
// El link corto /l/<code> lo reenvía Vercel a la Edge Function track-link (ver vercel.json).

const fichaOverlay = document.getElementById('ficha-overlay');
const fichaForm = document.getElementById('ficha-form');
const fichaProduct = document.getElementById('ficha-product');
const fichaStatus = document.getElementById('ficha-status');
const ciLinksListEl = document.getElementById('ci-links-list');
const ciLinksCountEl = document.getElementById('ci-links-count');

async function openFichaModal() {
  if (!state.channelActiveProspectId) return;
  fichaForm.reset();
  fichaStatus.textContent = '';
  fichaStatus.className = 'settings-status';
  const { data } = await supabase.from('products').select('id, name, url').not('url', 'is', null).order('name');
  const products = data ?? [];
  fichaProduct.innerHTML =
    `<option value="">${products.length ? '— Ninguno: escribir a mano —' : 'Sin productos con link de ficha'}</option>` +
    products.map((p) => `<option value="${p.id}" data-name="${escapeHtml(p.name)}" data-url="${escapeHtml(p.url)}">${escapeHtml(p.name)}</option>`).join('');
  fichaProduct.disabled = !products.length;
  fichaOverlay.hidden = false;
}
const closeFichaModal = () => (fichaOverlay.hidden = true);
document.getElementById('ficha-close')?.addEventListener('click', closeFichaModal);
fichaOverlay?.addEventListener('click', (ev) => ev.target === fichaOverlay && closeFichaModal());
fichaProduct?.addEventListener('change', () => {
  const opt = fichaProduct.selectedOptions[0];
  if (!opt?.value) return;
  fichaForm.elements.label.value = opt.dataset.name;
  fichaForm.elements.url.value = opt.dataset.url;
});

const trackedUrl = (code) => `${location.origin}/l/${code}`;

fichaForm?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const id = state.channelActiveProspectId;
  const label = fichaForm.elements.label.value.trim();
  const url = fichaForm.elements.url.value.trim();
  if (!id || !label || !/^https?:\/\/\S+$/i.test(url)) {
    fichaStatus.textContent = 'Indica el nombre y un link que empiece con https://';
    fichaStatus.className = 'settings-status err';
    return;
  }
  fichaStatus.textContent = 'Creando link…';
  const { data, error } = await supabase
    .from('tracked_links')
    .insert({ prospect_id: id, product_id: fichaProduct.value || null, label, target_url: url })
    .select('code')
    .single();
  if (error) {
    fichaStatus.textContent = `Error: ${error.message}`;
    fichaStatus.className = 'settings-status err';
    return;
  }
  const line = `🏡 ${label}: ${trackedUrl(data.code)}`;
  const cur = channelComposerInput.value.trim();
  channelComposerInput.value = cur ? `${cur}\n${line}` : line;
  channelComposerInput.dispatchEvent(new Event('input'));
  closeFichaModal();
  channelComposerInput.focus();
  loadCiLinks(id);
});

async function loadCiLinks(prospectId) {
  const { data, error } = await supabase
    .from('tracked_links')
    .select('id, code, label, clicks, last_click_at, created_at')
    .eq('prospect_id', prospectId)
    .order('created_at', { ascending: false })
    .limit(20);
  if (state.channelActiveProspectId !== prospectId) return;
  const rows = error ? [] : data ?? [];
  const seen = rows.filter((l) => l.clicks > 0).length;
  ciLinksCountEl.textContent = seen;
  ciLinksCountEl.hidden = !seen;
  ciLinksListEl.innerHTML = rows.length
    ? rows
        .map(
          (l) => `<div class="task-item${l.clicks ? '' : ' is-muted'}">
      <div class="task-body">
        <b>🏡 ${escapeHtml(l.label)}</b>
        <small class="${l.clicks ? 'link-seen' : 'muted'}">${l.clicks ? `👀 ${l.clicks} ${l.clicks === 1 ? 'visita' : 'visitas'} · última ${agTimeAgo(l.last_click_at)}` : `Sin abrir · enviada ${agTimeAgo(l.created_at)}`}</small>
        <small class="muted">${escapeHtml(trackedUrl(l.code))}</small>
      </div>
    </div>`
        )
        .join('')
    : '<p class="muted" style="margin:0;">Aún no le enviaste fichas. Usa 📎 › Ficha con seguimiento.</p>';
}

function closeChannelThread() {
  state.channelActiveProspectId = null;
  channelThreadEmptyEl.hidden = false;
  channelThreadEl.hidden = true;
  channelInfoPane.hidden = true;
  if (state.channelThreadRealtime) {
    supabase.removeChannel(state.channelThreadRealtime);
    state.channelThreadRealtime = null;
  }
}

function renderMessageContent(m) {
  if (m.media_type && !m.media_url) {
    return `<div class="media-expired">📎 Adjunto eliminado por antigüedad (más de 90 días)</div>${m.content ? `<div class="media-caption">${escapeHtml(m.content)}</div>` : ''}`;
  }
  const caption = m.content ? `<div class="media-caption">${escapeHtml(m.content)}</div>` : '';
  switch (m.media_type) {
    case 'image':
      return `<img src="${escapeHtml(m.media_url)}" alt="Imagen" />${caption}`;
    case 'video':
      return `<video src="${escapeHtml(m.media_url)}" controls></video>${caption}`;
    case 'audio':
      return `<audio src="${escapeHtml(m.media_url)}" controls></audio>${caption}`;
    case 'document':
      return `<a class="media-doc-link" href="${escapeHtml(m.media_url)}" target="_blank" rel="noopener">📎 ${escapeHtml(m.content || 'Archivo adjunto')}</a>`;
    default:
      return escapeHtml(m.content);
  }
}

function renderChannelThread(messages) {
  if (!messages.length) {
    channelThreadBodyEl.innerHTML = '<p class="muted">Sin mensajes todavía.</p>';
    return;
  }
  channelThreadBodyEl.innerHTML = messages.map((m) => `<div class="bubble bubble-${m.role}">${renderMessageContent(m)}</div>`).join('');
  channelThreadBodyEl.scrollTop = channelThreadBodyEl.scrollHeight;
}

// IA en pausa porque un asesor tomó la conversación (prospects.ia_pausada_hasta).
const ctIaPause = document.getElementById('ct-ia-pause');
function setIaPauseUI(p) {
  const until = p?.ia_pausada_hasta ? new Date(p.ia_pausada_hasta) : null;
  const active = Boolean(until && until.getTime() > Date.now());
  ctIaPause.hidden = !active;
  if (active) {
    const when = sameDay(until, new Date()) ? agTime(until) : `${until.toLocaleDateString('es-PE', { day: 'numeric', month: 'short' })} ${agTime(until)}`;
    ctIaPause.textContent = `⏸ IA en pausa hasta ${when} · Reanudar`;
  }
}
ctIaPause?.addEventListener('click', async () => {
  await updateActiveProspect({ ia_pausada_hasta: null, ia_pausa_motivo: null });
  setIaPauseUI(state.channelProspects.find((x) => x.id === state.channelActiveProspectId));
});

function setIaToggleUI(enabled) {
  ctIaToggle.textContent = enabled ? '🤖 IA On' : '🤖 IA Off';
  ctIaToggle.classList.toggle('is-on', enabled);
  ctIaToggle.classList.toggle('is-off', !enabled);
}

// ── Chips del header: Perfil y Etapa (dropdowns con check de selección) ──────

function getPerfilOptions() {
  const known = new Set(PERFIL_OPTIONS.map((o) => o.value));
  const custom = [...new Set(state.channelProspects.map((p) => p.perfil).filter(Boolean))]
    .filter((v) => !known.has(v))
    .map((v) => ({ value: v, label: v, color: '#8a8f98' }));
  return [...PERFIL_OPTIONS, ...custom];
}

function setPerfilChip(value) {
  const opt = getPerfilOptions().find((o) => o.value === value) ?? PERFIL_OPTIONS[0];
  ctPerfilDot.style.background = opt.color;
  ctPerfilLabel.textContent = opt.label;
}

function renderPerfilPanel(current) {
  const rows = getPerfilOptions()
    .map(
      (o) => `
    <div class="ct-option" data-value="${escapeHtml(o.value)}">
      <span class="ct-dot" style="background:${o.color}"></span>
      <span>${escapeHtml(o.label)}</span>
      ${o.value === current ? '<span class="ct-check">✓</span>' : ''}
    </div>`
    )
    .join('');
  ctPerfilPanel.innerHTML = `${rows}<div class="ct-dropdown-sep"></div><div class="ct-option ct-option-add" data-add-perfil="1">+ Agregar perfil</div>`;
}

function setEtapaChip(value) {
  const opt = ETAPA_OPTIONS.find((o) => o.value === (value ?? '')) ?? ETAPA_OPTIONS[0];
  ctEtapaIcon.textContent = opt.icon;
  ctEtapaLabel.textContent = opt.label;
  ctEtapaTrigger.classList.toggle('ct-chip-tinted', Boolean(value));
  ctEtapaTrigger.style.setProperty('--tint', opt.color);
}

function setOrigenChip(value) {
  const opt = origenMeta(value);
  ctOrigenIcon.textContent = opt.icon;
  ctOrigenLabel.textContent = value ? opt.label : 'Origen';
  ctOrigenTrigger.classList.toggle('ct-chip-tinted', Boolean(value));
  ctOrigenTrigger.style.setProperty('--tint', opt.color);
}

function renderOrigenPanel(current) {
  ctOrigenPanel.innerHTML = ORIGEN_OPTIONS.map(
    (o) => `
    <div class="ct-option" data-value="${o.value}">
      <span>${o.icon}</span>
      <span style="color:${o.color}">${escapeHtml(o.label)}</span>
      ${o.value === (current ?? '') ? '<span class="ct-check">✓</span>' : ''}
    </div>`
  ).join('');
}

function renderEtapaPanel(current) {
  const vendorId = state.channelProspects.find((x) => x.id === state.channelActiveProspectId)?.vendor_id;
  ctEtapaPanel.innerHTML = etapaOptionsFor(vendorId)
    .map(
      (o) => `
    <div class="ct-option" data-value="${o.value}">
      <span>${o.icon}</span>
      <span style="color:${o.color}">${escapeHtml(o.label)}</span>
      ${o.value === (current ?? '') ? '<span class="ct-check">✓</span>' : ''}
    </div>`
    )
    .join('');
}

// ── Panel "Info del cliente": estado, temperatura y etiquetas ────────────────

const ESTADO_PILL_COPY = {
  activo: { label: 'Activo', cls: 'status-activo' },
  inactivo: { label: 'Inactivo', cls: 'status-inactivo' },
  cerrado: { label: 'Cerrado', cls: 'status-cerrado' },
};

function setEstadoPill(estado) {
  const copy = ESTADO_PILL_COPY[estado] ?? ESTADO_PILL_COPY.activo;
  ciEstadoPill.innerHTML = `<span class="ci-status-dot"></span>${copy.label}`;
  ciEstadoPill.className = `ci-status-pill ${copy.cls}`;
}

const TEMP_LABEL_COLORS = { FRIO: 'var(--cold)', TIBIO: 'var(--warn)', CALIFICADO: 'var(--ok)', DESCARTADO: 'var(--off)' };

function setTempMeter(score, label) {
  const s = Math.max(0, Math.min(100, score ?? 0));
  const key = label || 'FRIO';
  const color = TEMP_LABEL_COLORS[key] ?? TEMP_LABEL_COLORS.FRIO;
  ciTempLabel.textContent = key;
  ciTempLabel.style.color = color;
  ciTempScore.textContent = `${s}/100`;
  ciTempFill.style.width = `${s}%`;
  ciTempFill.style.background = color;
}

function renderCiTags() {
  ciTagsList.innerHTML = state.ciTags
    .map(
      (t, i) => `
    <span class="ci-tag">${escapeHtml(t)}<button type="button" class="ci-tag-remove" data-idx="${i}" aria-label="Quitar etiqueta">✕</button></span>`
    )
    .join('');
}

ciTagsList.addEventListener('click', (ev) => {
  const btn = ev.target.closest('.ci-tag-remove');
  if (!btn) return;
  state.ciTags.splice(Number(btn.dataset.idx), 1);
  renderCiTags();
});

function showCiTagInput() {
  ciTagsAddBtn.hidden = true;
  ciTagInput.hidden = false;
  ciTagInput.value = '';
  ciTagInput.focus();
}

function commitCiTagInput() {
  const value = ciTagInput.value.trim();
  if (value && !state.ciTags.includes(value)) {
    state.ciTags.push(value);
    renderCiTags();
  }
  ciTagInput.hidden = true;
  ciTagsAddBtn.hidden = false;
}

ciTagsAddBtn.addEventListener('click', showCiTagInput);
ciTagInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    commitCiTagInput();
  } else if (ev.key === 'Escape') {
    ciTagInput.hidden = true;
    ciTagsAddBtn.hidden = false;
  }
});
ciTagInput.addEventListener('blur', commitCiTagInput);

// Rúbrica de calificación (Necesidad/Inversión/Urgencia/Autoridad): evaluación
// manual del asesor que define el score y la temperatura del lead. Al guardar,
// el trigger apply_calificacion_score() (migración 20260921010000) recalcula
// score/label/prioridad en la base; previewCalifTemp() es solo la vista previa.
const CALIF_RUBRIC = {
  necesidad: {
    max: 25,
    options: [
      { points: 25, label: 'Resolverlo ya' },
      { points: 20, label: 'Resolverlo pronto' },
      { points: 12, label: 'Mejorar / optimizar' },
      { points: 6, label: 'Estoy comparando opciones' },
      { points: 2, label: 'Solo info por ahora' },
    ],
  },
  inversion: {
    max: 30,
    options: [
      { points: 30, label: 'Presupuesto listo' },
      { points: 24, label: 'Tengo presupuesto, solo elijo' },
      { points: 14, label: 'Tengo presupuesto, pero ajusto según propuesta' },
      { points: 7, label: 'Depende de otra persona / situación' },
      { points: 2, label: 'Solo cotizo' },
    ],
  },
  urgencia: {
    max: 25,
    options: [
      { points: 25, label: '0–7 días' },
      { points: 20, label: '8–30 días' },
      { points: 12, label: '1–3 meses' },
      { points: 6, label: '3–6 meses' },
      { points: 2, label: 'Sin fecha' },
    ],
  },
  autoridad: {
    max: 20,
    options: [
      { points: 20, label: 'Yo decido' },
      { points: 14, label: 'Decidimos 2' },
      { points: 6, label: 'Yo influyo, decide otra persona' },
      { points: 2, label: 'Solo recopilo info' },
    ],
  },
};

function findCalifLabel(key, points) {
  return CALIF_RUBRIC[key].options.find((o) => o.points === points)?.label ?? 'Sin calificar';
}

function renderCalifOptions(key) {
  const container = document.querySelector(`[data-calif-options="${key}"]`);
  const current = state.ciCalif[key];
  container.innerHTML = CALIF_RUBRIC[key].options
    .map(
      (o) => `
    <div class="ci-calif-option ${o.points === current ? 'is-selected' : ''}" data-points="${o.points}">
      <span>${escapeHtml(o.label)}</span>
      <span class="ci-calif-option-points">+${o.points}</span>
    </div>`
    )
    .join('');
}

function setCalifUI(key) {
  const points = state.ciCalif[key];
  document.querySelector(`[data-calif-label="${key}"]`).textContent = points == null ? 'Sin calificar' : findCalifLabel(key, points);
  document.querySelector(`[data-calif-max="${key}"]`).textContent = `${points ?? 0}/${CALIF_RUBRIC[key].max}`;
  // Tarjeta: sin elegir (gris), poco (ámbar), la mitad o más (verde azulado), máximo (verde).
  const ratio = points == null ? 0 : points / CALIF_RUBRIC[key].max;
  const card = document.querySelector(`[data-calif-card="${key}"]`);
  card.dataset.level = points == null ? 'none' : ratio >= 1 ? 'full' : ratio >= 0.5 ? 'mid' : 'low';
  document.querySelector(`[data-calif-bar="${key}"]`).style.width = `${Math.round(ratio * 100)}%`;
  renderCalifOptions(key);
}

function setAllCalifUI() {
  Object.keys(CALIF_RUBRIC).forEach(setCalifUI);
}

// Espejo de apply_calificacion_score(): mismos umbrales que la base (≥70
// CALIFICADO, ≥40 TIBIO, si no FRIO; DESCARTADO conserva su label). Solo mueve
// el medidor mientras se elige; el valor real lo fija la base al guardar.
function previewCalifTemp() {
  const points = Object.values(state.ciCalif);
  if (points.every((v) => v == null)) return;
  const score = points.reduce((sum, v) => sum + (v ?? 0), 0);
  const p = state.channelProspects.find((x) => x.id === state.channelActiveProspectId);
  const label = p?.label === 'DESCARTADO' ? 'DESCARTADO' : score >= 70 ? 'CALIFICADO' : score >= 40 ? 'TIBIO' : 'FRIO';
  setTempMeter(score, label);
}

document.querySelectorAll('.ci-calif-select').forEach((detailsEl) => {
  const key = detailsEl.dataset.calif;
  detailsEl.addEventListener('toggle', () => {
    if (detailsEl.open) renderCalifOptions(key);
  });
  detailsEl.querySelector('.ci-calif-options').addEventListener('click', (ev) => {
    const opt = ev.target.closest('.ci-calif-option[data-points]');
    if (!opt) return;
    state.ciCalif[key] = Number(opt.dataset.points);
    setCalifUI(key);
    previewCalifTemp();
    detailsEl.open = false;
  });
});

// Campos personalizados: la DEFINICIÓN (nombre/tipo/opciones) vive en
// state.customFields y es global — la crea "+ Agregar" y aparece en el panel
// de cualquier chat de cualquier canal. El VALOR de cada campo sí es propio
// de cada prospecto (state.ciCustomValues, persistido en
// prospects.custom_field_values junto al resto del formulario).
const CUSTOM_FIELD_TYPES = [
  { value: 'text', icon: 'T', label: 'Texto', desc: 'Campo de texto simple' },
  { value: 'number', icon: '#', label: 'Número', desc: 'Solo valores numéricos' },
  { value: 'date', icon: '📅', label: 'Fecha', desc: 'Selector de fecha' },
  { value: 'select', icon: '☰', label: 'Lista desplegable', desc: 'Selección única de opciones' },
  { value: 'multiselect', icon: '☑', label: 'Selección múltiple', desc: 'Múltiples opciones' },
  { value: 'checkbox', icon: '◻', label: 'Casilla', desc: 'Sí o No' },
  { value: 'textarea', icon: '📝', label: 'Texto largo', desc: 'Área de texto expandida' },
  { value: 'email', icon: '✉️', label: 'Email', desc: 'Dirección de correo' },
  { value: 'phone', icon: '📞', label: 'Teléfono', desc: 'Número telefónico' },
  { value: 'url', icon: '🔗', label: 'URL', desc: 'Enlace web' },
];

function cfType(value) {
  return CUSTOM_FIELD_TYPES.find((t) => t.value === value) ?? CUSTOM_FIELD_TYPES[0];
}

function renderCustomFieldInput(field) {
  const value = state.ciCustomValues[field.id];
  const t = field.field_type;

  if (t === 'select') {
    const opts = (field.options ?? [])
      .map((o) => `<option value="${escapeHtml(o)}" ${o === value ? 'selected' : ''}>${escapeHtml(o)}</option>`)
      .join('');
    return `<select data-cf-input="${field.id}"><option value="">Seleccionar…</option>${opts}</select>`;
  }
  if (t === 'multiselect') {
    const selected = Array.isArray(value) ? value : [];
    const opts = (field.options ?? [])
      .map(
        (o) => `
      <label class="ci-cf-check-row">
        <input type="checkbox" data-cf-input="${field.id}" value="${escapeHtml(o)}" ${selected.includes(o) ? 'checked' : ''} />
        ${escapeHtml(o)}
      </label>`
      )
      .join('');
    return `<div class="ci-cf-checklist">${opts || '<p class="hint">Sin opciones configuradas.</p>'}</div>`;
  }
  if (t === 'checkbox') {
    return `<label class="ci-cf-check-row"><input type="checkbox" data-cf-input="${field.id}" ${value ? 'checked' : ''} /> Sí</label>`;
  }
  if (t === 'textarea') {
    return `<textarea data-cf-input="${field.id}" rows="3">${escapeHtml(value ?? '')}</textarea>`;
  }
  const inputType = { number: 'number', date: 'date', email: 'email', phone: 'tel', url: 'url' }[t] ?? 'text';
  return `<input type="${inputType}" data-cf-input="${field.id}" value="${escapeHtml(value ?? '')}" />`;
}

function renderCustomFields() {
  if (!state.customFields.length) {
    ciCustomFieldsList.innerHTML = '';
    return;
  }
  const vendorId = state.channelProspects.find((x) => x.id === state.channelActiveProspectId)?.vendor_id;
  ciCustomFieldsList.innerHTML = state.customFields
    .filter((f) => visibleForVendor(f, vendorId))
    .map(
      (f) => `
    <div class="ci-cf-field">
      <div class="ci-cf-header">
        <span class="ci-drag">⠿</span>
        <span class="ci-cf-icon">${cfType(f.field_type).icon}</span>
        <span>${escapeHtml(f.name)}${f.required ? ' *' : ''}</span>
      </div>
      ${renderCustomFieldInput(f)}
      ${f.help_text ? `<span class="hint ci-cf-help">${escapeHtml(f.help_text)}</span>` : ''}
    </div>`
    )
    .join('');
}

function readCiCustomValue(fieldId) {
  const field = state.customFields.find((f) => f.id === fieldId);
  if (!field) return;
  if (field.field_type === 'multiselect') {
    state.ciCustomValues[fieldId] = [...ciCustomFieldsList.querySelectorAll(`[data-cf-input="${fieldId}"]:checked`)].map((c) => c.value);
    return;
  }
  const el = ciCustomFieldsList.querySelector(`[data-cf-input="${fieldId}"]`);
  if (!el) return;
  state.ciCustomValues[fieldId] = field.field_type === 'checkbox' ? el.checked : el.value;
}

['input', 'change'].forEach((evt) =>
  ciCustomFieldsList.addEventListener(evt, (ev) => {
    const el = ev.target.closest('[data-cf-input]');
    if (!el) return;
    readCiCustomValue(el.dataset.cfInput);
  })
);

ciCustomFieldAddBtn.addEventListener('click', () => {
  customfieldForm.reset();
  cfOptionsGroup.hidden = true;
  setCfTypeUI('text');
  customfieldStatus.textContent = '';
  customfieldStatus.className = 'settings-status';
  customfieldOverlay.hidden = false;
});
document.getElementById('customfield-modal-close').addEventListener('click', () => (customfieldOverlay.hidden = true));
document.getElementById('customfield-cancel-btn').addEventListener('click', () => (customfieldOverlay.hidden = true));
customfieldOverlay.addEventListener('click', (ev) => {
  if (ev.target === customfieldOverlay) customfieldOverlay.hidden = true;
});

function setCfTypeUI(value) {
  const t = cfType(value);
  cfTypeValue.value = t.value;
  cfTypeTriggerIcon.textContent = t.icon;
  cfTypeTriggerLabel.textContent = t.label;
  cfOptionsGroup.hidden = t.value !== 'select' && t.value !== 'multiselect';
}

function renderCfTypePanel() {
  cfTypePanel.innerHTML = CUSTOM_FIELD_TYPES.map(
    (t) => `
    <div class="ct-option cf-type-option" data-value="${t.value}">
      <span class="cf-type-option-icon">${t.icon}</span>
      <span class="cf-type-option-text"><strong>${escapeHtml(t.label)}</strong><span class="hint">${escapeHtml(t.desc)}</span></span>
      ${t.value === cfTypeValue.value ? '<span class="ct-check">✓</span>' : ''}
    </div>`
  ).join('');
}

cfTypeTrigger.addEventListener('click', (ev) => {
  ev.stopPropagation();
  const willOpen = cfTypePanel.hidden;
  closeCtDropdowns();
  if (willOpen) renderCfTypePanel();
  cfTypePanel.hidden = !willOpen;
});
cfTypePanel.addEventListener('click', (ev) => {
  const opt = ev.target.closest('.cf-type-option[data-value]');
  if (!opt) return;
  cfTypePanel.hidden = true;
  setCfTypeUI(opt.dataset.value);
});

async function createCustomField(ev) {
  ev.preventDefault();
  const fd = new FormData(customfieldForm);
  const name = fd.get('name')?.toString().trim();
  const fieldType = fd.get('field_type')?.toString() || 'text';
  const needsOptions = fieldType === 'select' || fieldType === 'multiselect';
  const options = needsOptions
    ? fd
        .get('options_raw')
        ?.toString()
        .split('\n')
        .map((o) => o.trim())
        .filter(Boolean)
    : null;

  if (!name) {
    customfieldStatus.textContent = 'El nombre del campo es obligatorio.';
    customfieldStatus.className = 'settings-status err';
    return;
  }
  if (needsOptions && !options?.length) {
    customfieldStatus.textContent = 'Agrega al menos una opción.';
    customfieldStatus.className = 'settings-status err';
    return;
  }

  customfieldStatus.textContent = 'Creando…';
  customfieldStatus.className = 'settings-status';

  const { error } = await supabase.from('custom_fields').insert({
    name,
    field_type: fieldType,
    help_text: fd.get('help_text')?.toString().trim() || null,
    required: fd.get('required') === 'on',
    options,
  });

  if (error) {
    customfieldStatus.textContent = `Error: ${error.message}`;
    customfieldStatus.className = 'settings-status err';
    return;
  }

  customfieldStatus.textContent = 'Campo creado ✓';
  customfieldStatus.className = 'settings-status ok';
  await loadCustomFields();
  customfieldForm.reset();
  setTimeout(() => (customfieldOverlay.hidden = true), 500);
}
customfieldForm.addEventListener('submit', createCustomField);

function closeCtDropdowns(except) {
  document.querySelectorAll('.ct-dropdown-panel').forEach((p) => {
    if (p !== except) p.hidden = true;
  });
}

async function updateActiveProspect(fields) {
  const prospectId = state.channelActiveProspectId;
  if (!prospectId) return;
  const { error } = await supabase.from('prospects').update(fields).eq('id', prospectId);
  if (error) {
    notify(`No se pudo guardar: ${error.message}`);
    return;
  }
  const p = state.channelProspects.find((x) => x.id === prospectId);
  if (p) Object.assign(p, fields);
}

function subscribeChannelProspects(vendorId) {
  if (state.channelProspectsRealtime) supabase.removeChannel(state.channelProspectsRealtime);
  state.channelProspectsRealtime = supabase
    .channel(`channel-prospects-${vendorId}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'prospects', filter: `vendor_id=eq.${vendorId}` }, () => refreshChannelProspects(vendorId))
    .subscribe();
}

function subscribeChannelThread(prospectId) {
  if (state.channelThreadRealtime) supabase.removeChannel(state.channelThreadRealtime);
  state.channelThreadRealtime = supabase
    .channel(`channel-messages-${prospectId}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: `prospect_id=eq.${prospectId}` }, async () => {
      const messages = await loadMessages(prospectId);
      renderChannelThread(messages);
    })
    .subscribe();
}

async function callSendMessage(payload) {
  const resp = await fetch(`${FUNCTIONS_URL}/send-message`, {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(payload),
  });
  const json = await resp.json();
  if (!resp.ok || json.error) throw new Error(json.error || `HTTP ${resp.status}`);
  const messages = await loadMessages(payload.prospect_id);
  renderChannelThread(messages);
}

// ── Nuevo chat: escribir a un número ─────────────────────────────────────────
// send-message crea el lead (o reutiliza el del mismo número en el canal) y manda el primer mensaje.
// Con Meta solo funciona si el cliente escribió en las últimas 24 h; con canal QR no hay esa regla.

const newChatOverlay = document.getElementById('newchat-overlay');
const newChatForm = document.getElementById('newchat-form');
const newChatStatus = document.getElementById('newchat-status');

function openNewChat() {
  const vendors = visibleVendors();
  if (!vendors.length) return notify('No tienes canales disponibles para escribir.');
  document.getElementById('nc-vendor').innerHTML = vendors
    .map((v) => `<option value="${v.id}" ${v.id === state.channelVendorId ? 'selected' : ''}>${escapeHtml(v.name)}</option>`)
    .join('');
  newChatForm.reset();
  document.getElementById('nc-vendor').value = vendors.some((v) => v.id === state.channelVendorId) ? state.channelVendorId : vendors[0].id;
  newChatStatus.textContent = '';
  newChatStatus.className = 'settings-status';
  newChatOverlay.hidden = false;
  newChatForm.elements.phone.focus();
}

async function submitNewChat(ev) {
  ev.preventDefault();
  const f = newChatForm.elements;
  const digits = f.phone.value.replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length < 6) {
    newChatStatus.textContent = 'Escribe el número completo del cliente.';
    newChatStatus.className = 'settings-status err';
    return;
  }
  const submit = document.getElementById('newchat-submit');
  submit.disabled = true;
  newChatStatus.textContent = 'Enviando…';
  newChatStatus.className = 'settings-status';
  try {
    const resp = await fetch(`${FUNCTIONS_URL}/send-message`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({
        vendor_id: f.vendor_id.value,
        phone: `+${f.dial.value}${digits}`,
        name: f.name.value.trim(),
        text: f.text.value.trim(),
        ia_enabled: f.ia_enabled.checked,
      }),
    });
    const json = await resp.json();
    if (!resp.ok || json.error) throw new Error(json.error || `HTTP ${resp.status}`);
    newChatOverlay.hidden = true;
    if (state.section !== `vendor:${f.vendor_id.value}`) await setSection(`vendor:${f.vendor_id.value}`);
    await refreshChannelProspects(f.vendor_id.value);
    await openChannelProspect(json.prospect_id);
  } catch (err) {
    newChatStatus.textContent = `No se pudo enviar: ${err.message}`;
    newChatStatus.className = 'settings-status err';
  } finally {
    submit.disabled = false;
  }
}

document.getElementById('new-chat-btn').addEventListener('click', openNewChat);
document.getElementById('newchat-close').addEventListener('click', () => (newChatOverlay.hidden = true));
document.getElementById('newchat-cancel').addEventListener('click', () => (newChatOverlay.hidden = true));
newChatOverlay.addEventListener('click', (ev) => {
  if (ev.target === newChatOverlay) newChatOverlay.hidden = true;
});
newChatForm.addEventListener('submit', submitNewChat);

async function sendChannelMessage(ev) {
  ev.preventDefault();
  const text = channelComposerInput.value.trim();
  const prospectId = state.channelActiveProspectId;
  if (!text || !prospectId) return;

  channelComposerInput.value = '';
  channelComposerInput.disabled = true;

  try {
    await callSendMessage({ prospect_id: prospectId, text });
  } catch (err) {
    notify(`No se pudo enviar el mensaje: ${err.message}`);
    channelComposerInput.value = text;
  } finally {
    channelComposerInput.disabled = false;
    channelComposerInput.focus();
  }
}

// ── Composer: emojis, adjuntar y nota de voz ─────────────────────────────────

const EMOJI_LIST = [
  ['😀', 'sonrisa feliz'], ['😁', 'sonrisa feliz'], ['😂', 'risa lagrimas'], ['🤣', 'risa'], ['😊', 'sonrisa'],
  ['😍', 'enamorado corazon ojos'], ['🥰', 'enamorado'], ['😘', 'beso'], ['😉', 'guino'], ['😎', 'lentes cool'],
  ['🤔', 'pensando'], ['😅', 'nervioso'], ['😢', 'triste llorar'], ['😭', 'llorar fuerte'], ['😡', 'enojado'],
  ['😱', 'sorpresa grito'], ['😴', 'dormir'], ['🙄', 'ojos en blanco'], ['🙂', 'sonrisa leve'], ['😐', 'neutral'],
  ['👍', 'bien pulgar arriba'], ['👎', 'mal pulgar abajo'], ['👏', 'aplauso'], ['🙏', 'gracias por favor rezar'], ['💪', 'fuerza brazo'],
  ['🤝', 'trato mano'], ['👋', 'hola saludo'], ['✌️', 'paz victoria'], ['🤞', 'suerte dedos'], ['👌', 'ok perfecto'],
  ['❤️', 'amor corazon'], ['💙', 'corazon azul'], ['💚', 'corazon verde'], ['💛', 'corazon amarillo'], ['🧡', 'corazon naranja'],
  ['💜', 'corazon morado'], ['🔥', 'fuego genial'], ['⭐', 'estrella'], ['✨', 'brillos'], ['🎉', 'fiesta celebracion'],
  ['🎊', 'confeti'], ['✅', 'listo check'], ['❌', 'no equis'], ['⚠️', 'alerta advertencia'], ['❓', 'pregunta'],
  ['❗', 'exclamacion importante'], ['💯', 'cien puntos'], ['🕐', 'hora reloj'], ['📅', 'calendario fecha'], ['📍', 'ubicacion'],
  ['🏠', 'casa'], ['🏢', 'edificio oficina'], ['🏗️', 'construccion obra'], ['🌆', 'ciudad'], ['🚗', 'auto carro'],
  ['💰', 'dinero plata'], ['💵', 'billete dolar'], ['💳', 'tarjeta pago'], ['📈', 'crece grafico'], ['📉', 'baja grafico'],
  ['📊', 'grafico estadistica'], ['🏦', 'banco'], ['🔑', 'llave'], ['📞', 'telefono llamada'], ['📱', 'celular whatsapp'],
  ['✉️', 'sobre correo mensaje'], ['📧', 'email'], ['📎', 'clip archivo adjunto'], ['📄', 'documento archivo'], ['📝', 'nota escribir'],
  ['📷', 'camara foto'], ['🎥', 'video camara'], ['🎬', 'video pelicula'], ['🎤', 'microfono audio'], ['📦', 'paquete caja'],
  ['🛒', 'carrito compra venta'], ['🛍️', 'bolsas compras'], ['🎁', 'regalo'], ['🏆', 'trofeo premio'], ['🚀', 'cohete rapido'],
  ['⏰', 'alarma despertador'], ['⌛', 'tiempo espera'], ['🌟', 'destacado'], ['💡', 'idea foco'], ['📌', 'pin fijar'],
  ['👀', 'ojos mirar'], ['🙌', 'manos arriba celebrar'], ['🤗', 'abrazo'], ['😇', 'angel bueno'], ['🥳', 'fiesta celebracion cara'],
];

function renderEmojiGrid(query = '') {
  const q = query.trim().toLowerCase();
  const filtered = q ? EMOJI_LIST.filter(([, names]) => names.includes(q)) : EMOJI_LIST;
  composerEmojiGrid.innerHTML =
    filtered.map(([e]) => `<button type="button" data-emoji="${e}">${e}</button>`).join('') ||
    '<p class="muted" style="grid-column:1/-1;padding:8px;">Sin resultados.</p>';
}

composerEmojiBtn.addEventListener('click', (ev) => {
  ev.stopPropagation();
  const willOpen = composerEmojiPanel.hidden;
  closeCtDropdowns();
  if (willOpen) {
    composerEmojiSearch.value = '';
    renderEmojiGrid();
  }
  composerEmojiPanel.hidden = !willOpen;
});
composerEmojiSearch.addEventListener('input', () => renderEmojiGrid(composerEmojiSearch.value));
composerEmojiGrid.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-emoji]');
  if (!btn) return;
  const start = channelComposerInput.selectionStart ?? channelComposerInput.value.length;
  const end = channelComposerInput.selectionEnd ?? channelComposerInput.value.length;
  const val = channelComposerInput.value;
  channelComposerInput.value = val.slice(0, start) + btn.dataset.emoji + val.slice(end);
  const cursor = start + btn.dataset.emoji.length;
  channelComposerInput.focus();
  channelComposerInput.setSelectionRange(cursor, cursor);
});

function setComposerStatus(text, isError = false) {
  if (!text) {
    composerStatus.hidden = true;
    composerStatus.textContent = '';
    return;
  }
  composerStatus.hidden = false;
  composerStatus.textContent = text;
  composerStatus.className = isError ? 'composer-status err' : 'composer-status';
}

async function uploadAndSendMedia(file, mediaType, caption = '') {
  const prospectId = state.channelActiveProspectId;
  if (!prospectId) return;

  setComposerStatus(`Subiendo ${file.name}…`);
  try {
    const ext = file.name.includes('.') ? file.name.split('.').pop() : mediaType;
    // Prefijo de empresa: la política de subida solo permite la propia.
    const path = `${state.me.organization.id}/${prospectId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const { error: uploadError } = await supabase.storage.from('chat-media').upload(path, file, { contentType: file.type || undefined });
    if (uploadError) {
      if (/row-level security|violates/i.test(uploadError.message)) {
        throw new Error('Tu empresa alcanzó el límite de almacenamiento de su plan. Pide ampliarlo para subir más archivos.');
      }
      throw new Error(`No se pudo subir el archivo: ${uploadError.message}`);
    }

    const { data: pub } = supabase.storage.from('chat-media').getPublicUrl(path);
    setComposerStatus('Enviando…');
    await callSendMessage({
      prospect_id: prospectId,
      text: caption,
      media_url: pub.publicUrl,
      media_type: mediaType,
      file_name: file.name,
    });
    setComposerStatus('');
  } catch (err) {
    setComposerStatus(err.message, true);
  }
}

composerAttachBtn.addEventListener('click', (ev) => {
  ev.stopPropagation();
  const willOpen = composerAttachPanel.hidden;
  closeCtDropdowns();
  composerAttachPanel.hidden = !willOpen;
});
composerAttachPanel.addEventListener('click', (ev) => {
  const opt = ev.target.closest('.ct-option[data-attach]');
  if (!opt) return;
  composerAttachPanel.hidden = true;
  const type = opt.dataset.attach;
  if (type === 'ficha') return openFichaModal();
  composerFileInput.accept = type === 'image' ? 'image/*' : type === 'video' ? 'video/*' : '*/*';
  composerFileInput.dataset.mediaType = type;
  composerFileInput.click();
});
composerFileInput.addEventListener('change', () => {
  const file = composerFileInput.files?.[0];
  const mediaType = composerFileInput.dataset.mediaType;
  composerFileInput.value = '';
  if (!file || !state.channelActiveProspectId) return;
  const caption = channelComposerInput.value.trim();
  channelComposerInput.value = '';
  uploadAndSendMedia(file, mediaType, caption);
});

function pickAudioMimeType() {
  const candidates = ['audio/ogg;codecs=opus', 'audio/ogg', 'audio/webm;codecs=opus', 'audio/webm'];
  return candidates.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) ?? '';
}

async function toggleAudioRecording() {
  if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
    state.mediaRecorder.stop();
    return;
  }
  if (!state.channelActiveProspectId) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    notify('Este navegador no soporta grabar audio.');
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = pickAudioMimeType();
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    state.recordingChunks = [];
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) state.recordingChunks.push(e.data);
    };
    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      composerMicBtn.classList.remove('is-recording');
      const blob = new Blob(state.recordingChunks, { type: recorder.mimeType || 'audio/ogg' });
      const ext = (recorder.mimeType || '').includes('webm') ? 'webm' : 'ogg';
      const file = new File([blob], `nota-de-voz.${ext}`, { type: blob.type });
      await uploadAndSendMedia(file, 'audio');
    };
    recorder.start();
    state.mediaRecorder = recorder;
    composerMicBtn.classList.add('is-recording');
  } catch (err) {
    notify(`No se pudo acceder al micrófono: ${err.message}`);
  }
}

composerMicBtn.addEventListener('click', toggleAudioRecording);

async function saveChannelInfo(ev) {
  ev.preventDefault();
  const prospectId = state.channelActiveProspectId;
  if (!prospectId) return;

  ciStatus.textContent = 'Guardando…';
  ciStatus.className = 'settings-status';

  const { data: saved, error } = await supabase
    .from('prospects')
    .update({
      etiquetas: state.ciTags,
      handled_by_agent_id: ciAgent.value || null,
      origen_detalle: ciOrigenDetalle.value.trim() || null,
      zona: ciZona.value.trim() || null,
      presupuesto: ciPresupuesto.value ? Number(ciPresupuesto.value) : null,
      notas: ciNotas.value.trim(),
      calif_necesidad: state.ciCalif.necesidad,
      calif_inversion: state.ciCalif.inversion,
      calif_urgencia: state.ciCalif.urgencia,
      calif_autoridad: state.ciCalif.autoridad,
      custom_field_values: state.ciCustomValues,
      custom_field_meta: fichaMetaAfterHumanEdit(prospectId),
    })
    .eq('id', prospectId)
    .select('score, label, prioridad')
    .single();

  if (error) {
    ciStatus.textContent = `Error: ${error.message}`;
    ciStatus.className = 'settings-status err';
    return;
  }
  // score/label/prioridad los recalcula la base a partir de la rúbrica.
  const p = state.channelProspects.find((x) => x.id === prospectId);
  if (p) Object.assign(p, saved);
  setTempMeter(saved.score, saved.label);
  renderChannelContacts();
  ciStatus.textContent = 'Guardado ✓';
  ciStatus.className = 'settings-status ok';
}

channelSearchInput.addEventListener('input', () => {
  state.channelSearch = channelSearchInput.value;
  renderChannelContacts();
});
document.querySelector('.channel-list-tabs').addEventListener('click', (ev) => {
  const btn = ev.target.closest('.chip');
  if (!btn) return;
  state.channelTab = btn.dataset.channelTab;
  document.querySelectorAll('.channel-list-tabs .chip').forEach((c) => c.classList.toggle('is-active', c === btn));
  renderChannelContacts();
});
channelContactsEl.addEventListener('click', (ev) => {
  const row = ev.target.closest('.channel-contact-row');
  if (!row) return;
  openChannelProspect(row.dataset.id);
});
channelComposer.addEventListener('submit', sendChannelMessage);
channelInfoForm.addEventListener('submit', saveChannelInfo);

ctPerfilTrigger.addEventListener('click', (ev) => {
  ev.stopPropagation();
  const willOpen = ctPerfilPanel.hidden;
  closeCtDropdowns();
  if (willOpen) {
    const p = state.channelProspects.find((x) => x.id === state.channelActiveProspectId);
    renderPerfilPanel(p?.perfil ?? 'nuevo');
  }
  ctPerfilPanel.hidden = !willOpen;
});
ctPerfilPanel.addEventListener('click', async (ev) => {
  const addBtn = ev.target.closest('[data-add-perfil]');
  if (addBtn) {
    const name = await promptDialog('Nombre del nuevo perfil');
    const value = name?.trim();
    if (!value) return;
    ctPerfilPanel.hidden = true;
    await updateActiveProspect({ perfil: value });
    setPerfilChip(value);
    return;
  }
  const opt = ev.target.closest('.ct-option[data-value]');
  if (!opt) return;
  ctPerfilPanel.hidden = true;
  await updateActiveProspect({ perfil: opt.dataset.value });
  setPerfilChip(opt.dataset.value);
});

ctEtapaTrigger.addEventListener('click', (ev) => {
  ev.stopPropagation();
  const willOpen = ctEtapaPanel.hidden;
  closeCtDropdowns();
  if (willOpen) {
    const p = state.channelProspects.find((x) => x.id === state.channelActiveProspectId);
    renderEtapaPanel(p?.etapa ?? '');
  }
  ctEtapaPanel.hidden = !willOpen;
});
ctEtapaPanel.addEventListener('click', async (ev) => {
  const opt = ev.target.closest('.ct-option[data-value]');
  if (!opt) return;
  ctEtapaPanel.hidden = true;
  await updateActiveProspect({ etapa: opt.dataset.value || null });
  setEtapaChip(opt.dataset.value);
});

ctOrigenTrigger.addEventListener('click', (ev) => {
  ev.stopPropagation();
  const willOpen = ctOrigenPanel.hidden;
  closeCtDropdowns();
  if (willOpen) {
    const p = state.channelProspects.find((x) => x.id === state.channelActiveProspectId);
    renderOrigenPanel(p?.origen ?? '');
  }
  ctOrigenPanel.hidden = !willOpen;
});
ctOrigenPanel.addEventListener('click', async (ev) => {
  const opt = ev.target.closest('.ct-option[data-value]');
  if (!opt) return;
  ctOrigenPanel.hidden = true;
  await updateActiveProspect({ origen: opt.dataset.value || null });
  setOrigenChip(opt.dataset.value);
});

document.addEventListener('click', (ev) => {
  const path = ev.composedPath ? ev.composedPath() : [];
  const insideCtDropdown = path.some((el) => el.classList?.contains('ct-dropdown'));
  if (!insideCtDropdown) closeCtDropdowns();
});

ctIaToggle.addEventListener('click', async () => {
  const prospectId = state.channelActiveProspectId;
  const p = state.channelProspects.find((x) => x.id === prospectId);
  if (!p) return;
  const next = !p.ia_enabled;
  setIaToggleUI(next);
  const { error } = await supabase.from('prospects').update({ ia_enabled: next }).eq('id', prospectId);
  if (error) {
    setIaToggleUI(p.ia_enabled);
    notify(`No se pudo cambiar el estado de la IA: ${error.message}`);
  }
});

// ── Configuración del canal (IA + palabras clave) ────────────────────────────

const keySetEl = document.getElementById('f-key-set');
const keyLabelEl = document.getElementById('f-key-label');
const keyHintEl = document.getElementById('f-key-hint');

function setKeyFieldMode(keySet) {
  keySetEl.hidden = !keySet;
  keyLabelEl.hidden = keySet;
  keyHintEl.textContent = keySet ? '(pega la nueva; en blanco = no cambiar)' : '(pégala para activar el bot)';
}

document.getElementById('f-key-change').addEventListener('click', () => {
  keySetEl.hidden = true;
  keyLabelEl.hidden = false;
  settingsForm.elements['ai_api_key'].focus();
});

function openSettings(vendorId) {
  const v = state.vendors.find((x) => x.id === vendorId);
  if (!v) return;
  state.configVendorId = vendorId;
  settingsTitle.textContent = `Configuración · ${v.name}`;
  settingsForm.elements['ai_provider'].value = v.ai_provider;
  settingsForm.elements['ai_model'].value = v.ai_model ?? '';
  settingsForm.elements['ai_api_key'].value = '';
  // Con clave guardada se muestra "conectada" (la clave nunca llega al panel); sin clave, el campo queda libre.
  setKeyFieldMode(Boolean(v.ai_key_set));
  aiTestStatus.textContent = '';
  settingsForm.elements['keywords'].value = (v.keywords ?? []).join(', ');
  settingsForm.elements['system_prompt'].value = v.system_prompt ?? '';
  settingsStatus.textContent = '';
  settingsStatus.className = 'settings-status';
  settingsOverlay.hidden = false;
}

// Prueba la clave de IA con el proveedor y modelo del formulario (o la guardada si no se escribió otra).
const aiTestBtn = document.getElementById('f-ai-test-btn');
const aiTestStatus = document.getElementById('f-ai-test-status');

async function testAiConnection() {
  const fd = new FormData(settingsForm);
  const payload = {
    action: 'test',
    vendor_id: state.configVendorId,
    ai_provider: fd.get('ai_provider'),
    ai_model: fd.get('ai_model') || undefined,
  };
  const apiKey = fd.get('ai_api_key');
  if (apiKey) payload.ai_api_key = apiKey;

  aiTestBtn.disabled = true;
  aiTestStatus.textContent = 'Probando…';
  aiTestStatus.className = 'settings-status';
  try {
    const resp = await fetch(`${FUNCTIONS_URL}/update-vendor-ai`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify(payload),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || json.error) throw new Error(json.error || `HTTP ${resp.status}`);
    aiTestStatus.textContent = `${json.ok ? '✓' : '✗'} ${json.message}`;
    aiTestStatus.className = `settings-status ${json.ok ? 'ok' : 'err'}`;
  } catch (err) {
    aiTestStatus.textContent = `Error: ${err.message}`;
    aiTestStatus.className = 'settings-status err';
  } finally {
    aiTestBtn.disabled = false;
  }
}
aiTestBtn.addEventListener('click', testAiConnection);

async function saveSettings(ev) {
  ev.preventDefault();
  const fd = new FormData(settingsForm);
  const vendorId = state.configVendorId;

  // Palabras clave se guardan directo en `vendors` (no las maneja la Edge Function).
  const keywords = (fd.get('keywords') || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);

  const payload = {
    vendor_id: vendorId,
    ai_provider: fd.get('ai_provider'),
    ai_model: fd.get('ai_model') || undefined,
    system_prompt: fd.get('system_prompt') || '',
  };
  const apiKey = fd.get('ai_api_key');
  if (apiKey) payload.ai_api_key = apiKey;

  settingsStatus.textContent = 'Guardando…';
  settingsStatus.className = 'settings-status';

  try {
    const resp = await fetch(`${FUNCTIONS_URL}/update-vendor-ai`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify(payload),
    });
    const json = await resp.json();
    if (!resp.ok || json.error) throw new Error(json.error || `HTTP ${resp.status}`);

    const { error: kwError } = await supabase.from('vendors').update({ keywords }).eq('id', vendorId);
    if (kwError) throw new Error(kwError.message);

    settingsStatus.textContent = 'Guardado ✓';
    settingsStatus.className = 'settings-status ok';
    await loadVendors();
    setTimeout(() => (settingsOverlay.hidden = true), 700);
  } catch (err) {
    settingsStatus.textContent = `Error: ${err.message}`;
    settingsStatus.className = 'settings-status err';
  }
}

// ── Agregar canal ────────────────────────────────────────────────────────────

const DEFAULT_AI_MODEL = {
  anthropic: 'claude-sonnet-4-6',
  openai: 'gpt-4o',
  google: 'gemini-2.0-flash',
};

function readAiConfig(fd) {
  const ai_provider = fd.get('ai_provider')?.toString().trim() || '';
  const ai_api_key = fd.get('ai_api_key')?.toString().trim() || '';
  if (!ai_provider) return {};
  return { ai_provider, ai_api_key, ai_model: DEFAULT_AI_MODEL[ai_provider] };
}

// ── Conexión por QR (Evolution API) ──────────────────────────────────────────
// Toda la comunicación con Evolution pasa por la Edge Function evolution-connect:
// crea el canal + la instancia, devuelve el QR y dice cuándo se escaneó.

const vendorQrPanel = document.getElementById('vf-qr-panel');
const vendorQrImg = document.getElementById('vf-qr-img');
const vendorQrLoading = document.getElementById('vf-qr-loading');
const vendorQrStatus = document.getElementById('vf-qr-status');
const QR_POLL_MS = 3000;
const QR_TIMEOUT_MS = 5 * 60 * 1000;

let qrSession = null; // { vendorId, timer, startedAt }

async function callEvolutionConnect(payload) {
  const resp = await fetch(`${FUNCTIONS_URL}/evolution-connect`, {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(payload),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || json.error) throw new Error(json.error || `HTTP ${resp.status}`);
  return json;
}

// Evolution responde un instante sin imagen mientras regenera el QR: se conserva el último bueno.
function showQr(qr) {
  if (qr) vendorQrImg.src = qr;
  const hasQr = Boolean(vendorQrImg.getAttribute('src'));
  vendorQrLoading.style.display = hasQr ? 'none' : '';
  vendorQrImg.hidden = !hasQr;
}

function setQrStatus(text, cls = '') {
  vendorQrStatus.textContent = text;
  vendorQrStatus.className = `settings-status ${cls}`.trim();
}

function stopQrSession() {
  if (qrSession) clearTimeout(qrSession.timer);
  qrSession = null;
  vendorQrPanel.hidden = true;
  vendorForm.hidden = false;
}

function scheduleQrPoll(session, delay = QR_POLL_MS) {
  session.timer = setTimeout(async () => {
    if (qrSession !== session) return;
    if (Date.now() - session.startedAt > QR_TIMEOUT_MS) {
      setQrStatus('El código venció. Cancela y vuelve a crear el canal.', 'err');
      return;
    }
    try {
      const st = await callEvolutionConnect({ action: 'status', vendor_id: session.vendorId });
      if (qrSession !== session) return;
      if (st.connected) {
        stopQrSession();
        await onVendorCreated();
        return;
      }
      showQr(st.qr);
    } catch (err) {
      if (qrSession !== session) return;
      setQrStatus(`Reintentando… (${err.message})`, 'err');
    }
    if (qrSession === session) scheduleQrPoll(session);
  }, delay);
}

async function createVendorEvolution(fd, name) {
  const phone_number = fd.get('phone_number')?.toString().trim() || null;

  const created = await callEvolutionConnect({
    action: 'create',
    name,
    phone_number,
    ...readAiConfig(fd),
  });

  vendorForm.hidden = true;
  vendorQrPanel.hidden = false;
  vendorQrImg.removeAttribute('src');
  showQr(created.qr);
  setQrStatus('Esperando que escanees el código…');
  qrSession = { vendorId: created.vendor_id, timer: null, startedAt: Date.now() };
  scheduleQrPoll(qrSession, created.qr ? QR_POLL_MS : 1000);
  await loadVendors();
}

// Vuelve a vincular un canal QR que perdió la sesión de WhatsApp (teléfono desvinculado, etc.).
// El canal y sus conversaciones se conservan: solo se pide un QR nuevo para la misma instancia.
async function reconnectVendorQr(vendorId) {
  stopQrSession();
  document.getElementById('vendor-modal-title').textContent = 'Reconectar canal';
  vendorForm.hidden = true;
  vendorQrPanel.hidden = false;
  vendorQrImg.removeAttribute('src');
  showQr(null);
  setQrStatus('Generando código…');
  vendorOverlay.hidden = false;
  try {
    const st = await callEvolutionConnect({ action: 'status', vendor_id: vendorId });
    if (st.connected) {
      stopQrSession();
      vendorOverlay.hidden = true;
      await loadVendors();
      return;
    }
    showQr(st.qr);
    setQrStatus('Esperando que escanees el código…');
    qrSession = { vendorId, timer: null, startedAt: Date.now(), reconnect: true };
    scheduleQrPoll(qrSession, st.qr ? QR_POLL_MS : 1000);
  } catch (err) {
    setQrStatus(`Error: ${err.message}`, 'err');
  }
}

// Cerrar el modal con un QR pendiente cancela el canal (si no, quedaría "Sin conectar").
async function closeVendorModal() {
  const session = qrSession;
  stopQrSession();
  vendorOverlay.hidden = true;
  if (!session) return;
  if (session.reconnect) return loadVendors(); // un canal que ya existía no se borra al cancelar
  try {
    await callEvolutionConnect({ action: 'delete', vendor_id: session.vendorId });
  } catch (err) {
    console.warn('No se pudo cancelar el canal pendiente:', err.message);
  }
  await loadVendors();
}

// Crea/actualiza el canal Meta en meta-exchange (con `access_token` manual o con
// el `code` de Embedded Signup) y guarda el teléfono del asesor si se indicó.
async function callMetaExchange(fd, name, credentials) {
  const phone_number = fd.get('meta_phone_number')?.toString().trim() || null;

  const resp = await fetch(`${FUNCTIONS_URL}/meta-exchange`, {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify({
      ...credentials,
      vendor_name: name,
      ...readAiConfig(fd),
    }),
  });
  const json = await resp.json();
  if (!resp.ok || json.error) throw new Error(json.error || `HTTP ${resp.status}`);

  if (phone_number) {
    const { error } = await supabase.from('vendors').update({ phone_number }).eq('id', json.vendor_id);
    if (error) throw new Error(error.message);
  }
}

async function createVendorMeta(fd, name) {
  const phone_number_id = fd.get('meta_phone_number_id')?.toString().trim();
  const waba_id = fd.get('meta_waba_id')?.toString().trim();
  const access_token = fd.get('meta_access_token')?.toString().trim();

  if (!phone_number_id || !waba_id || !access_token) {
    throw new Error('Phone Number ID, WABA ID y el access token son obligatorios.');
  }

  await callMetaExchange(fd, name, { access_token, phone_number_id, waba_id });
}

// ── Conectar canal Meta con Facebook (WhatsApp Embedded Signup) ──────────────
// FB.login devuelve un `code` (vale 30 s) y, por separado, un mensaje postMessage
// con el número y la cuenta de WhatsApp elegidos. Se esperan ambos y se envían a
// meta-exchange, que canjea el code por el token en el servidor.

let fbSdkPromise = null;

function loadFacebookSdk() {
  if (fbSdkPromise) return fbSdkPromise;
  fbSdkPromise = new Promise((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB.init({ appId: META_APP_ID, autoLogAppEvents: true, xfbml: false, version: FB_SDK_VERSION });
      resolve(window.FB);
    };
    const script = document.createElement('script');
    script.src = 'https://connect.facebook.net/es_LA/sdk.js';
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => {
      fbSdkPromise = null;
      script.remove();
      reject(new Error('No se pudo cargar el SDK de Facebook. Desactiva el bloqueador de anuncios e inténtalo de nuevo.'));
    };
    document.head.appendChild(script);
  });
  return fbSdkPromise;
}

function isFacebookOrigin(origin) {
  try {
    const host = new URL(origin).hostname;
    return host === 'facebook.com' || host.endsWith('.facebook.com');
  } catch {
    return false;
  }
}

// Resuelve con { code, phone_number_id, waba_id }; rechaza si el usuario cancela o Meta falla.
// Con coexistence=true el número ya vive en la app de WhatsApp Business: Meta solo devuelve el
// waba_id (el número lo resuelve meta-exchange) y el número sigue funcionando en el teléfono.
function runEmbeddedSignup(coexistence = false) {
  return new Promise((resolve, reject) => {
    let code = null;
    let session = null;
    let timer = null;
    let settled = false;

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      fn(value);
    };
    const tryFinish = () => {
      if (code && session) settle(resolve, { code, ...session });
    };

    function onMessage(ev) {
      if (!isFacebookOrigin(ev.origin)) return;
      let msg = ev.data;
      if (typeof msg === 'string') {
        try { msg = JSON.parse(msg); } catch { return; }
      }
      if (msg?.type !== 'WA_EMBEDDED_SIGNUP') return;

      if (msg.event === 'CANCEL') {
        return settle(reject, new Error('Cancelaste la conexión antes de terminar.'));
      }
      if (msg.data?.error_message) {
        return settle(reject, new Error(`Meta reportó un error: ${msg.data.error_message}`));
      }
      if (String(msg.event ?? '').startsWith('FINISH')) {
        if (coexistence) {
          if (!msg.data?.waba_id) {
            return settle(reject, new Error('Meta no devolvió la cuenta de WhatsApp Business. Vuelve a intentarlo.'));
          }
          session = { waba_id: msg.data.waba_id, coexistence: true };
          if (msg.data.phone_number_id) session.phone_number_id = msg.data.phone_number_id;
        } else {
          if (!msg.data?.phone_number_id || !msg.data?.waba_id) {
            return settle(reject, new Error('No elegiste un número de WhatsApp Business. Vuelve a intentarlo y selecciona uno.'));
          }
          session = { phone_number_id: msg.data.phone_number_id, waba_id: msg.data.waba_id };
        }
        tryFinish();
      }
    }
    window.addEventListener('message', onMessage);

    window.FB.login(
      (resp) => {
        if (!resp.authResponse?.code) {
          return settle(reject, new Error('Facebook no autorizó la conexión (cancelaste o negaste el permiso).'));
        }
        code = resp.authResponse.code;
        // El code caduca a los 30 s: si Meta no manda el número, no sirve seguir esperando.
        timer = setTimeout(() => settle(reject, new Error('Meta no devolvió el número elegido a tiempo. Inténtalo de nuevo.')), 20000);
        tryFinish();
      },
      {
        config_id: META_CONFIG_ID,
        response_type: 'code',
        override_default_response_type: true,
        extras: coexistence
          ? { setup: {}, featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' }
          : { setup: {}, sessionInfoVersion: '3' },
      }
    );
  });
}

async function connectVendorWithFacebook(coexistence = false) {
  const fd = new FormData(vendorForm);
  const name = fd.get('name')?.toString().trim();
  const setStatus = (text, cls = '') => {
    vendorStatus.textContent = text;
    vendorStatus.className = `settings-status ${cls}`.trim();
  };

  if (!name) return setStatus('Escribe primero el nombre del canal.', 'err');
  if (!window.FB) {
    setStatus('Cargando el SDK de Facebook… vuelve a pulsar en un momento.');
    loadFacebookSdk().catch((err) => setStatus(err.message, 'err'));
    return;
  }

  vendorFbConnectBtn.disabled = true;
  vendorFbCoexistBtn.disabled = true;
  setStatus('Esperando la autorización de Facebook…');
  try {
    const session = await runEmbeddedSignup(coexistence);
    setStatus('Conectando el canal…');
    await callMetaExchange(fd, name, session);
  } catch (err) {
    setStatus(`Error: ${err.message}`, 'err');
    return;
  } finally {
    vendorFbConnectBtn.disabled = false;
    vendorFbCoexistBtn.disabled = false;
  }
  await onVendorCreated();
}

async function createVendor(ev) {
  ev.preventDefault();
  const fd = new FormData(vendorForm);
  const name = fd.get('name')?.toString().trim();
  const isMeta = vendorConnectionType.value === 'meta';

  if (!name) {
    vendorStatus.textContent = 'El nombre del canal es obligatorio.';
    vendorStatus.className = 'settings-status err';
    return;
  }

  vendorStatus.textContent = isMeta ? 'Conectando con Meta…' : 'Creando canal y generando QR…';
  vendorStatus.className = 'settings-status';

  try {
    if (isMeta) {
      await createVendorMeta(fd, name);
    } else {
      await createVendorEvolution(fd, name);
      return; // onVendorCreated corre cuando se escanea el QR
    }
  } catch (err) {
    vendorStatus.textContent = `Error: ${err.message}`;
    vendorStatus.className = 'settings-status err';
    return;
  }

  await onVendorCreated();
}

async function onVendorCreated() {
  vendorStatus.textContent = 'Canal creado ✓';
  vendorStatus.className = 'settings-status ok';
  await loadVendors();
  vendorForm.reset();
  updateVendorFormConnectionType();
  setTimeout(() => (vendorOverlay.hidden = true), 600);
}

// ── Usuarios de la empresa (vendedores con login por teléfono / admins) ──────
// Toda la administración de usuarios pasa por la Edge Function admin-users
// (crea el usuario de Auth, su perfil y —para vendedores— su fila en agents).

const agentUserType = document.getElementById('agent-user-type');
const agentVendedorFields = document.getElementById('agent-vendedor-fields');
const agentAdminFields = document.getElementById('agent-admin-fields');
const agentRoleSelect = document.getElementById('agent-role-select');
const agentModalOrg = document.getElementById('agent-modal-org');

const agentTypeChoice = document.getElementById('agent-type-choice');

function syncAgentModalType() {
  const isAdmin = agentUserType.value === 'admin';
  agentVendedorFields.hidden = isAdmin;
  agentAdminFields.hidden = !isAdmin;
  agentTypeChoice.querySelectorAll('[data-type]').forEach((b) => {
    const on = b.dataset.type === agentUserType.value;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-checked', String(on));
  });
}
agentUserType.addEventListener('change', syncAgentModalType);
agentTypeChoice.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-type]');
  if (!btn) return;
  agentUserType.value = btn.dataset.type;
  syncAgentModalType();
});

function openAgentModal(orgId = null) {
  state.agentModalOrgId = orgId;
  agentForm.reset();
  agentUserType.value = 'vendedor';
  syncAgentModalType();

  // Los roles de otra empresa no son visibles (RLS): admin-users asigna el
  // rol "Vendedores" de esa empresa por defecto.
  const foreignOrg = orgId && orgId !== state.me.organization.id;
  agentRoleSelect.innerHTML = foreignOrg
    ? '<option value="">Vendedores (por defecto)</option>'
    : state.roles
        .filter((r) => !r.is_system)
        .map((r) => `<option value="${r.id}" ${r.name === 'Vendedores' ? 'selected' : ''}>${escapeHtml(r.name)}</option>`)
        .join('') || '<option value="">Vendedores (por defecto)</option>';

  // Siempre se muestra a qué empresa pertenecerá el usuario (la propia o, si eres super-admin, la elegida).
  const org = foreignOrg ? state.organizations.find((o) => o.id === orgId) : state.me.organization;
  agentModalOrg.hidden = !org;
  const used = foreignOrg ? org?.agents_count : state.agents.length;
  const quota = org?.max_agents !== undefined && used !== undefined ? ` · Vendedores: ${used} de ${org.max_agents}` : '';
  agentModalOrg.textContent = org ? `Empresa: ${org.name}${quota}` : '';

  agentStatus.textContent = '';
  agentStatus.className = 'settings-status';
  agentOverlay.hidden = false;
}

async function createAgent(ev) {
  ev.preventDefault();
  const fd = new FormData(agentForm);
  const setErr = (msg) => {
    agentStatus.textContent = msg;
    agentStatus.className = 'settings-status err';
  };

  const userType = fd.get('user_type');
  const fullName = [fd.get('first_name'), fd.get('last_name')]
    .map((s) => String(s ?? '').trim())
    .filter(Boolean)
    .join(' ');
  const password = String(fd.get('password') ?? '');
  if (!fullName) return setErr('El nombre es obligatorio.');
  if (password.length < 6) return setErr('La contraseña debe tener al menos 6 caracteres.');

  const payload = { user_type: userType, full_name: fullName, password };
  if (state.agentModalOrgId) payload.organization_id = state.agentModalOrgId;

  if (userType === 'admin') {
    const email = String(fd.get('admin_email') ?? '').trim().toLowerCase();
    if (!email) return setErr('El correo es obligatorio para un administrador.');
    payload.email = email;
  } else {
    const e164 = normalizePhone(fd.get('dial'), fd.get('phone'));
    if (!e164) return setErr('Número de WhatsApp inválido: elige el país y escribe el número sin el código.');
    payload.phone = e164;
    const email = String(fd.get('email') ?? '').trim().toLowerCase();
    if (email) payload.email = email;
    const roleId = String(fd.get('role_id') ?? '');
    if (roleId) payload.role_id = roleId;
    const expires = String(fd.get('access_expires_at') ?? '').trim();
    if (expires) payload.access_expires_at = expires;
  }

  agentStatus.textContent = 'Creando…';
  agentStatus.className = 'settings-status';

  try {
    await callAdminUsers('create_user', payload);
  } catch (err) {
    return setErr(`Error: ${err.message}`);
  }

  agentStatus.textContent = 'Usuario creado ✓';
  agentStatus.className = 'settings-status ok';
  await Promise.all([loadAgents(), loadProfiles()]);
  renderVendorCards();
  renderConfigVendedores();
  if (state.agentModalOrgId) await loadOrganizations();
  agentForm.reset();
  setTimeout(() => (agentOverlay.hidden = true), 600);
}

// Vendedor sin login (fila de agents sin perfil): se borra directo.
async function deleteAgent(agentId) {
  const agent = state.agents.find((a) => a.id === agentId);
  if (!agent) return;
  if (!await confirmDialog(`¿Eliminar a ${agent.name}?`)) return;

  const { error } = await supabase.from('agents').delete().eq('id', agentId);
  if (error) {
    notify(`No se pudo eliminar: ${error.message}`);
    return;
  }
  await loadAgents();
  renderVendorCards();
  renderConfigVendedores();
}

async function refreshUsersViews() {
  await Promise.all([loadAgents(), loadProfiles()]);
  renderVendorCards();
  renderConfigVendedores();
  if (state.me?.isSuperAdmin && state.section === 'empresas') await loadOrganizations();
}

async function deleteUser(profile) {
  const label = profile.full_name || profile.email;
  if (!await confirmDialog(`¿Eliminar el usuario de ${label}? Ya no podrá iniciar sesión.`)) return;
  try {
    await callAdminUsers('delete_user', { user_id: profile.id, delete_agent: true });
  } catch (err) {
    notify(`No se pudo eliminar: ${err.message}`);
    return;
  }
  await refreshUsersViews();
}

async function resetUserPassword(profile) {
  const pwd = await promptDialog(`Nueva contraseña para ${profile.full_name || profile.email} (mínimo 6 caracteres)`, { type: 'password', okLabel: 'Cambiar' });
  if (pwd === null) return;
  if (pwd.length < 6) {
    notify('La contraseña debe tener al menos 6 caracteres.');
    return;
  }
  try {
    await callAdminUsers('reset_password', { user_id: profile.id, new_password: pwd });
    notify('Contraseña actualizada ✓');
  } catch (err) {
    notify(`No se pudo cambiar la contraseña: ${err.message}`);
  }
}

async function toggleUserActive(profile) {
  const next = !profile.is_active;
  if (!next && !await confirmDialog(`¿Desactivar a ${profile.full_name || profile.email}? Perderá el acceso de inmediato.`)) return;
  try {
    await callAdminUsers('set_active', { user_id: profile.id, is_active: next });
  } catch (err) {
    notify(`No se pudo cambiar el estado: ${err.message}`);
    return;
  }
  await refreshUsersViews();
}

// Cambiar el nombre con el que se ve a un usuario en las listas (por ejemplo, el de su empresa).
const renameOverlay = document.getElementById('rename-overlay');
const renameForm = document.getElementById('rename-form');
const renameStatus = document.getElementById('rename-status');
let renameTarget = null;

function renameUser(profile) {
  renameTarget = profile;
  renameForm.elements.full_name.value = profile.full_name || '';
  renameStatus.textContent = '';
  renameStatus.className = 'settings-status';
  renameOverlay.hidden = false;
  renameForm.elements.full_name.focus();
}

renameForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const name = renameForm.elements.full_name.value.trim();
  if (!name) return;
  renameStatus.textContent = 'Guardando…';
  renameStatus.className = 'settings-status';
  try {
    await callAdminUsers('update_user', { user_id: renameTarget.id, full_name: name });
  } catch (err) {
    renameStatus.textContent = `Error: ${err.message}`;
    renameStatus.className = 'settings-status err';
    return;
  }
  if (renameTarget.id === state.me.user.id) {
    state.me.profile.full_name = name;
    renderAccountChip();
  }
  renameOverlay.hidden = true;
  await refreshUsersViews();
});
document.getElementById('rename-close').addEventListener('click', () => (renameOverlay.hidden = true));
renameOverlay.addEventListener('click', (ev) => {
  if (ev.target === renameOverlay) renameOverlay.hidden = true;
});

function userActionButtons(profile) {
  const isSelf = profile.id === state.me.user.id;
  if (profile.is_super_admin && !state.me.isSuperAdmin) return '';
  const rename = `<button type="button" class="btn-icon js-user-rename" data-user-id="${profile.id}" title="Cambiar nombre" aria-label="Cambiar nombre">✎</button>`;
  // Sobre uno mismo solo se permite renombrar (no desactivarse, borrarse ni cambiar la contraseña desde aquí).
  if (isSelf) return rename;
  return `
    ${rename}
    <button type="button" class="btn-icon js-user-reset" data-user-id="${profile.id}" title="Cambiar contraseña" aria-label="Cambiar contraseña">🔑</button>
    <button type="button" class="btn-icon js-user-toggle" data-user-id="${profile.id}" title="${profile.is_active ? 'Desactivar' : 'Activar'}" aria-label="${profile.is_active ? 'Desactivar' : 'Activar'}">${profile.is_active ? '⏸' : '▶️'}</button>
    <button type="button" class="btn-icon js-user-delete" data-user-id="${profile.id}" title="Eliminar" aria-label="Eliminar">🗑</button>
  `;
}

function handleUserActionClick(ev) {
  const btn = ev.target.closest('.js-user-rename, .js-user-reset, .js-user-toggle, .js-user-delete');
  if (!btn) return false;
  const profile = state.profiles.find((p) => p.id === btn.dataset.userId);
  if (!profile) return true;
  if (btn.classList.contains('js-user-rename')) renameUser(profile);
  else if (btn.classList.contains('js-user-reset')) resetUserPassword(profile);
  else if (btn.classList.contains('js-user-toggle')) toggleUserActive(profile);
  else deleteUser(profile);
  return true;
}

function renderConfigVendedores() {
  const orgId = state.me.organization.id;
  const profiles = state.profiles.filter((p) => p.organization_id === orgId);
  const roleName = (agent) => (agent?.role_id ? state.roles.find((r) => r.id === agent.role_id)?.name : null) || 'Sin rol';

  const rows = profiles.map((p) => {
    const agent = p.agent_id ? state.agents.find((a) => a.id === p.agent_id) : null;
    const isVendedor = p.user_type === 'vendedor';
    const name = p.full_name || agent?.name || p.email;
    const expired = agent?.access_expires_at && agent.access_expires_at < new Date().toISOString().slice(0, 10);
    const access = !p.is_active
      ? '<span class="role-badge role-badge-off">Desactivado</span>'
      : expired
        ? '<span class="role-badge role-badge-off">Vencido</span>'
        : agent?.access_expires_at
          ? `<span class="role-badge role-badge-ok">Hasta ${escapeHtml(agent.access_expires_at)}</span>`
          : '<span class="role-badge role-badge-ok">Activo</span>';
    return `
      <tr data-id="${p.id}">
        <td>
          <div class="config-vendor-cell">
            <span class="account-avatar">${initials(name)}</span>
            <span>${escapeHtml(name)}${p.is_super_admin ? ' <span class="role-badge role-badge-info">Plataforma</span>' : ''}</span>
          </div>
        </td>
        <td>${isVendedor ? `📱 ${escapeHtml(p.phone) || '—'}` : `✉️ ${escapeHtml(p.email)}`}</td>
        <td>${escapeHtml(isVendedor ? agent?.email : p.email) || '—'}</td>
        <td><span class="role-badge ${isVendedor ? '' : 'role-badge-full'}">${isVendedor ? escapeHtml(roleName(agent)) : 'Administrador'}</span></td>
        <td>${access}</td>
        <td>${userActionButtons(p)}</td>
      </tr>
    `;
  });

  // Vendedores creados sin login (antes del SaaS): se pueden vincular creando
  // su usuario, o eliminar.
  for (const a of state.agents) {
    if (profiles.some((p) => p.agent_id === a.id)) continue;
    rows.push(`
      <tr data-id="${a.id}">
        <td>
          <div class="config-vendor-cell">
            <span class="account-avatar">${initials(a.name)}</span>
            <span>${escapeHtml(a.name)}</span>
          </div>
        </td>
        <td><span class="muted">Sin usuario</span></td>
        <td>${escapeHtml(a.email) || '—'}</td>
        <td><span class="role-badge">${escapeHtml(roleName(a))}</span></td>
        <td><span class="muted">—</span></td>
        <td><button type="button" class="btn-icon config-delete-agent-btn" data-id="${a.id}" title="Eliminar" aria-label="Eliminar">🗑</button></td>
      </tr>
    `);
  }

  configVendorsTbody.innerHTML = rows.join('') || `<tr class="empty-row"><td colspan="6">No hay usuarios todavía. Crea el primero con “＋ Nuevo usuario”.</td></tr>`;
}

configVendorsTbody.addEventListener('click', (ev) => {
  if (handleUserActionClick(ev)) return;
  const btn = ev.target.closest('.config-delete-agent-btn');
  if (!btn) return;
  deleteAgent(btn.dataset.id);
});

// ── Empresas (solo super-admin) ──────────────────────────────────────────────

const viewEmpresas = document.getElementById('view-empresas');
const orgsTbody = document.getElementById('orgs-tbody');
const orgOverlay = document.getElementById('org-overlay');
const orgForm = document.getElementById('org-form');
const orgStatus = document.getElementById('org-status');

async function loadOrganizations() {
  try {
    const json = await callAdminUsers('list_organizations');
    state.organizations = json.organizations ?? [];
  } catch (err) {
    orgsTbody.innerHTML = `<tr class="empty-row"><td colspan="8">Error cargando empresas: ${escapeHtml(err.message)}</td></tr>`;
    return;
  }
  renderOrgsTable();
}

function renderOrgsTable() {
  if (!state.organizations.length) {
    orgsTbody.innerHTML = `<tr class="empty-row"><td colspan="8">No hay empresas todavía.</td></tr>`;
    return;
  }
  orgsTbody.innerHTML = state.organizations
    .map((o) => {
      const isMine = o.id === state.me.organization.id;
      const expanded = state.expandedOrgIds.has(o.id);
      const users = state.profiles.filter((p) => p.organization_id === o.id);
      const usersRow = expanded
        ? `<tr class="org-users-row"><td colspan="8"><div class="org-users">${
            users
              .map(
                (p) => `
                  <div class="org-user">
                    <span class="account-avatar">${initials(p.full_name || p.email)}</span>
                    <span><strong>${escapeHtml(p.full_name || p.email)}</strong> <span class="muted">· ${p.user_type === 'vendedor' ? `📱 ${escapeHtml(p.phone) || '—'}` : `✉️ ${escapeHtml(p.email)}`} · ${p.user_type === 'admin' ? 'Administrador' : 'Vendedor'}${p.is_active ? '' : ' · <em>desactivado</em>'}</span></span>
                    <span class="org-user-actions">${userActionButtons(p)}</span>
                  </div>`
              )
              .join('') || '<span class="muted">Sin usuarios.</span>'
          }</div></td></tr>`
        : '';
      return `
        <tr data-id="${o.id}">
          <td><strong>${escapeHtml(o.name)}</strong>${isMine ? ' <span class="role-badge role-badge-info">Tu empresa</span>' : ''}<br><small class="muted">${sectionsSummary(o)}</small></td>
          <td>${o.channels_count} / ${o.max_channels}</td>
          <td>${o.agents_count ?? 0} / ${o.max_agents}</td>
          <td>${orgPlanCell(o)}</td>
          <td>${orgUsageCell(o)}</td>
          <td>${(o.admins ?? []).map((a) => escapeHtml(a.email)).join('<br>') || '—'}</td>
          <td>${o.is_active ? '<span class="role-badge role-badge-ok">Activa</span>' : '<span class="role-badge role-badge-off">Desactivada</span>'}</td>
          <td>
            <div class="org-actions">
              <button type="button" class="btn-org js-org-limit" data-id="${o.id}" title="Cambiar el máximo de canales y vendedores">Límites</button>
              <button type="button" class="btn-org js-org-add-user" data-id="${o.id}" title="Crear un administrador o vendedor en esta empresa">+ Usuario</button>
              ${isMine ? '' : `<button type="button" class="btn-org ${o.is_active ? 'btn-org-danger' : 'btn-org-ok'} js-org-toggle" data-id="${o.id}" title="${o.is_active ? 'Bloquear el acceso de esta empresa' : 'Volver a habilitar esta empresa'}">${o.is_active ? 'Desactivar' : 'Activar'}</button>`}
              ${isMine || !state.me.isSuperAdmin ? '' : `<button type="button" class="btn-org btn-org-danger js-org-delete" data-id="${o.id}" title="Borrar la empresa y todos sus datos para siempre">Eliminar</button>`}
              <button type="button" class="btn-org js-org-expand" data-id="${o.id}" title="Mostrar u ocultar los usuarios de la empresa">Usuarios ${expanded ? '▾' : '▸'}</button>
            </div>
          </td>
        </tr>
        ${usersRow}
      `;
    })
    .join('');
}

orgsTbody.addEventListener('click', async (ev) => {
  if (handleUserActionClick(ev)) return;
  const btn = ev.target.closest('.js-org-limit, .js-org-add-user, .js-org-toggle, .js-org-expand, .js-org-delete');
  if (!btn) return;
  const org = state.organizations.find((o) => o.id === btn.dataset.id);
  if (!org) return;

  if (btn.classList.contains('js-org-expand')) {
    if (state.expandedOrgIds.has(org.id)) state.expandedOrgIds.delete(org.id);
    else state.expandedOrgIds.add(org.id);
    renderOrgsTable();
    return;
  }
  if (btn.classList.contains('js-org-add-user')) {
    openAgentModal(org.id === state.me.organization.id ? null : org.id);
    return;
  }
  if (btn.classList.contains('js-org-limit')) {
    openOrgLimits(org);
    return;
  }
  if (btn.classList.contains('js-org-delete')) {
    orgDeleteTarget = org;
    orgDeleteForm.reset();
    document.getElementById('org-delete-warning').textContent = `Vas a eliminar "${org.name}" con todos sus usuarios, canales, leads y chats. No se puede deshacer.`;
    orgDeleteStatus.textContent = '';
    orgDeleteStatus.className = 'settings-status';
    orgDeleteOverlay.hidden = false;
    orgDeleteForm.elements.name.focus();
    return;
  }
  if (btn.classList.contains('js-org-toggle')) {
    const next = !org.is_active;
    if (!next && !await confirmDialog(`¿Desactivar la empresa ${org.name}? Ninguno de sus usuarios podrá entrar.`)) return;
    try {
      await callAdminUsers('set_organization_active', { organization_id: org.id, is_active: next });
    } catch (err) {
      notify(`No se pudo cambiar el estado: ${err.message}`);
      return;
    }
    await loadOrganizations();
  }
});

const orgDeleteOverlay = document.getElementById('org-delete-overlay');
const orgDeleteForm = document.getElementById('org-delete-form');
const orgDeleteStatus = document.getElementById('org-delete-status');
let orgDeleteTarget = null;
document.getElementById('org-delete-close').addEventListener('click', () => (orgDeleteOverlay.hidden = true));
orgDeleteOverlay.addEventListener('click', (ev) => {
  if (ev.target === orgDeleteOverlay) orgDeleteOverlay.hidden = true;
});
orgDeleteForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const org = orgDeleteTarget;
  if (!org) return;
  const fail = (msg) => {
    orgDeleteStatus.textContent = msg;
    orgDeleteStatus.className = 'settings-status err';
  };
  if (orgDeleteForm.elements.name.value.trim() !== org.name) return fail('El nombre no coincide.');
  orgDeleteStatus.textContent = 'Eliminando…';
  orgDeleteStatus.className = 'settings-status';
  try {
    await callAdminUsers('delete_organization', { organization_id: org.id, pin: orgDeleteForm.elements.pin.value });
  } catch (err) {
    return fail(`Error: ${err.message}`);
  }
  orgDeleteOverlay.hidden = true;
  state.expandedOrgIds.delete(org.id);
  await loadOrganizations();
});

document.getElementById('create-org-btn').addEventListener('click', () => {
  orgForm.reset();
  renderSectionPicker(document.getElementById('org-sections'), null);
  orgStatus.textContent = '';
  orgStatus.className = 'settings-status';
  orgOverlay.hidden = false;
});
document.getElementById('org-modal-close').addEventListener('click', () => (orgOverlay.hidden = true));
orgOverlay.addEventListener('click', (ev) => {
  if (ev.target === orgOverlay) orgOverlay.hidden = true;
});

orgForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const fd = new FormData(orgForm);
  const payload = {
    name: String(fd.get('name') ?? '').trim(),
    max_channels: Number.parseInt(String(fd.get('max_channels') ?? '1'), 10),
    max_agents: Number.parseInt(String(fd.get('max_agents') ?? '5'), 10),
    max_ai_messages: Number.parseInt(String(fd.get('max_ai_messages') ?? '1000'), 10),
    max_storage_mb: Number.parseInt(String(fd.get('max_storage_mb') ?? '500'), 10),
    plan_expires_at: fd.get('plan_expires_at') || null,
    enabled_sections: readSectionPicker(document.getElementById('org-sections')),
    admin: {
      email: String(fd.get('admin_email') ?? '').trim().toLowerCase(),
      password: String(fd.get('admin_password') ?? ''),
      full_name: String(fd.get('admin_full_name') ?? '').trim(),
    },
  };
  orgStatus.textContent = 'Creando…';
  orgStatus.className = 'settings-status';
  try {
    await callAdminUsers('create_organization', payload);
  } catch (err) {
    orgStatus.textContent = `Error: ${err.message}`;
    orgStatus.className = 'settings-status err';
    return;
  }
  orgStatus.textContent = 'Empresa creada ✓';
  orgStatus.className = 'settings-status ok';
  await Promise.all([loadProfiles(), loadOrganizations()]);
  setTimeout(() => (orgOverlay.hidden = true), 600);
});

function setConfigTab(tab) {
  state.configTab = tab;
  configTabsEl.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-active', c.dataset.configTab === tab));
  Object.entries(configPanels).forEach(([key, el]) => (el.hidden = key !== tab));
}
configTabsEl.addEventListener('click', (ev) => {
  const btn = ev.target.closest('.chip[data-config-tab]');
  if (!btn) return;
  setConfigTab(btn.dataset.configTab);
});

// ── Roles y permisos ─────────────────────────────────────────────────────────

async function loadRoles() {
  const { data, error } = await supabase
    .from('roles')
    .select('*')
    .order('is_system', { ascending: false })
    .order('created_at', { ascending: true });
  if (error) {
    console.error('Error cargando roles:', error.message);
    return;
  }
  state.roles = data ?? [];
}

function renderRolesTable() {
  if (!state.roles.length) {
    rolesTbody.innerHTML = `<tr class="empty-row"><td colspan="2">No hay roles todavía.</td></tr>`;
    return;
  }

  rolesTbody.innerHTML = state.roles
    .map((r) => {
      const count = r.permissions.length;
      const expanded = state.expandedRoleIds.has(r.id);
      const badge = r.is_system
        ? `<span class="role-badge role-badge-full">Acceso completo</span>`
        : `<span class="role-badge">Personalizado</span><span class="muted role-perm-count">${count} permiso${count === 1 ? '' : 's'}</span>`;
      const actions = r.is_system
        ? ''
        : `
          <button type="button" class="btn-icon role-edit-btn" data-id="${r.id}" title="Editar" aria-label="Editar">✏️</button>
          <button type="button" class="btn-icon role-delete-btn" data-id="${r.id}" title="Eliminar" aria-label="Eliminar">🗑</button>
        `;
      const chipsRow = expanded
        ? `<tr class="role-chips-row"><td colspan="2"><div class="role-chips">${r.permissions
            .map((key) => (ALL_PERMISSIONS_BY_KEY[key] ? `<span class="role-chip">${escapeHtml(ALL_PERMISSIONS_BY_KEY[key].label)}</span>` : ''))
            .join('') || '<span class="muted">Sin permisos.</span>'}</div></td></tr>`
        : '';
      return `
        <tr data-id="${r.id}">
          <td>
            <div class="role-row-name">
              <span class="role-shield">🛡️</span>
              <strong>${escapeHtml(r.name)}</strong>
              ${badge}
            </div>
          </td>
          <td>
            ${actions}
            <button type="button" class="btn-icon role-toggle-btn" data-id="${r.id}" aria-label="Ver permisos">${expanded ? '▾' : '▸'}</button>
          </td>
        </tr>
        ${chipsRow}
      `;
    })
    .join('');
}

rolesTbody.addEventListener('click', (ev) => {
  const editBtn = ev.target.closest('.role-edit-btn');
  if (editBtn) {
    const role = state.roles.find((r) => r.id === editBtn.dataset.id);
    if (role) openRoleModal('edit', role);
    return;
  }
  const delBtn = ev.target.closest('.role-delete-btn');
  if (delBtn) {
    deleteRole(delBtn.dataset.id);
    return;
  }
  const toggleBtn = ev.target.closest('.role-toggle-btn');
  if (toggleBtn) {
    const id = toggleBtn.dataset.id;
    if (state.expandedRoleIds.has(id)) state.expandedRoleIds.delete(id);
    else state.expandedRoleIds.add(id);
    renderRolesTable();
  }
});

async function deleteRole(roleId) {
  const role = state.roles.find((r) => r.id === roleId);
  if (!role || role.is_system) return;
  if (!await confirmDialog(`¿Eliminar el rol "${role.name}"?`)) return;

  const { error } = await supabase.from('roles').delete().eq('id', roleId);
  if (error) {
    notify(`No se pudo eliminar: ${error.message}`);
    return;
  }
  await loadRoles();
  renderRolesTable();
}

function renderTemplatePicker() {
  roleTemplatePicker.innerHTML = Object.entries(ROLE_TEMPLATES)
    .map(
      ([key, t]) => `
        <button type="button" class="role-template-card ${state.roleModalTemplate === key ? 'is-active' : ''}" data-template="${key}">
          <strong>${escapeHtml(t.label)} ${t.warn ? '⚠️' : ''}</strong>
          <span class="muted">${escapeHtml(t.description)}</span>
          <span class="role-template-count">${t.permissions.length} permisos</span>
        </button>
      `
    )
    .join('');
}

function renderPermissionCategories() {
  const selected = state.roleModalPermissions;
  rolePermissionsList.innerHTML = PERMISSION_CATEGORIES.map((cat) => {
    const total = cat.permissions.length;
    const checked = cat.permissions.filter((p) => selected.has(p.key)).length;
    const allChecked = checked === total;
    const noteClass = cat.danger ? 'role-cat-danger' : cat.warn ? 'role-cat-warn' : '';
    const note = cat.danger || cat.warn;
    const isOpen = state.roleModalOpenCats.has(cat.key);
    return `
      <div class="role-category ${noteClass}">
        <button type="button" class="role-category-header" data-cat-toggle="${cat.key}">
          <span class="role-cat-caret">${isOpen ? '▾' : '▸'}</span>
          <span class="role-cat-label">${escapeHtml(cat.label)}</span>
          <span class="role-cat-count">${checked} de ${total}</span>
          <span class="role-cat-toggle-all" data-cat-toggle-all="${cat.key}">${allChecked ? 'Quitar todo' : 'Todo'}</span>
        </button>
        ${note ? `<p class="role-cat-note">${escapeHtml(note)}</p>` : ''}
        <div class="role-cat-body" data-cat-body="${cat.key}" ${isOpen ? '' : 'hidden'}>
          ${cat.permissions
            .map(
              (p) => `
                <label class="role-perm-row">
                  <input type="checkbox" data-perm="${p.key}" ${selected.has(p.key) ? 'checked' : ''} />
                  <span>
                    <strong>${escapeHtml(p.label)}</strong>
                    <span class="muted role-perm-desc">${escapeHtml(p.desc)}</span>
                  </span>
                </label>
              `
            )
            .join('')}
        </div>
      </div>
    `;
  }).join('');

  const total = ALL_PERMISSION_KEYS.length;
  rolePermissionsCount.textContent = selected.size ? `${selected.size} de ${total} seleccionados` : 'Sin permisos seleccionados';
}

function openRoleModal(mode, role = null) {
  state.roleModalMode = mode;
  state.editingRoleId = role?.id ?? null;
  state.roleModalPermissions = new Set(role?.permissions ?? []);
  state.roleModalOpenCats = new Set();
  state.roleModalTemplate = null;

  roleModalTitle.textContent = mode === 'edit' ? 'Editar rol' : 'Nuevo rol';
  roleModalSubtitle.textContent =
    mode === 'edit' ? 'Ajusta el nombre y los permisos de este rol.' : 'Elige un punto de partida y ajusta los permisos si hace falta.';
  roleTemplatePicker.hidden = mode === 'edit';
  roleNameInput.value = role?.name ?? '';
  roleSubmitBtn.textContent = mode === 'edit' ? 'Guardar cambios' : 'Crear rol';
  roleStatus.textContent = '';
  roleStatus.className = 'settings-status';

  if (mode === 'create') renderTemplatePicker();
  renderPermissionCategories();
  roleOverlay.hidden = false;
}

roleTemplatePicker.addEventListener('click', (ev) => {
  const card = ev.target.closest('[data-template]');
  if (!card) return;
  const key = card.dataset.template;
  state.roleModalTemplate = key;
  state.roleModalPermissions = new Set(ROLE_TEMPLATES[key].permissions);
  renderTemplatePicker();
  renderPermissionCategories();
});

rolePermissionsList.addEventListener('click', (ev) => {
  const toggleAll = ev.target.closest('[data-cat-toggle-all]');
  if (toggleAll) {
    const cat = PERMISSION_CATEGORIES.find((c) => c.key === toggleAll.dataset.catToggleAll);
    const allChecked = cat.permissions.every((p) => state.roleModalPermissions.has(p.key));
    cat.permissions.forEach((p) => (allChecked ? state.roleModalPermissions.delete(p.key) : state.roleModalPermissions.add(p.key)));
    renderPermissionCategories();
    return;
  }
  const header = ev.target.closest('.role-category-header');
  if (header) {
    const catKey = header.dataset.catToggle;
    if (state.roleModalOpenCats.has(catKey)) state.roleModalOpenCats.delete(catKey);
    else state.roleModalOpenCats.add(catKey);
    renderPermissionCategories();
  }
});

rolePermissionsList.addEventListener('change', (ev) => {
  const cb = ev.target.closest('input[data-perm]');
  if (!cb) return;
  if (cb.checked) state.roleModalPermissions.add(cb.dataset.perm);
  else state.roleModalPermissions.delete(cb.dataset.perm);
  renderPermissionCategories();
});

async function saveRole(ev) {
  ev.preventDefault();
  const name = roleNameInput.value.trim();
  if (!name) {
    roleStatus.textContent = 'El nombre del rol es obligatorio.';
    roleStatus.className = 'settings-status err';
    return;
  }

  roleStatus.textContent = 'Guardando…';
  roleStatus.className = 'settings-status';

  const payload = { name, permissions: Array.from(state.roleModalPermissions) };
  const { error } = state.editingRoleId
    ? await supabase.from('roles').update(payload).eq('id', state.editingRoleId)
    : await supabase.from('roles').insert(payload);

  if (error) {
    roleStatus.textContent = `Error: ${error.message}`;
    roleStatus.className = 'settings-status err';
    return;
  }

  roleStatus.textContent = state.editingRoleId ? 'Rol actualizado ✓' : 'Rol creado ✓';
  roleStatus.className = 'settings-status ok';
  await loadRoles();
  renderRolesTable();
  setTimeout(() => (roleOverlay.hidden = true), 600);
}

document.getElementById('create-role-btn').addEventListener('click', () => openRoleModal('create'));
document.getElementById('role-modal-close').addEventListener('click', () => (roleOverlay.hidden = true));
roleOverlay.addEventListener('click', (ev) => {
  if (ev.target === roleOverlay) roleOverlay.hidden = true;
});
roleForm.addEventListener('submit', saveRole);

// ── Asignar vendedor a un canal ───────────────────────────────────────────────

function openAssign(vendorId) {
  const v = state.vendors.find((x) => x.id === vendorId);
  if (!v) return;
  state.assignVendorId = vendorId;
  assignSelect.innerHTML =
    '<option value="">Sin asignar</option>' +
    state.agents.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
  assignSelect.value = v.assigned_agent_id ?? '';
  assignStatus.textContent = '';
  assignStatus.className = 'settings-status';
  assignOverlay.hidden = false;
}

async function saveAssign(ev) {
  ev.preventDefault();
  const agentId = assignSelect.value || null;
  assignStatus.textContent = 'Guardando…';
  assignStatus.className = 'settings-status';

  const { error } = await supabase
    .from('vendors')
    .update({ assigned_agent_id: agentId })
    .eq('id', state.assignVendorId);

  if (error) {
    assignStatus.textContent = `Error: ${error.message}`;
    assignStatus.className = 'settings-status err';
    return;
  }

  assignStatus.textContent = 'Guardado ✓';
  assignStatus.className = 'settings-status ok';
  await loadVendors();
  setTimeout(() => (assignOverlay.hidden = true), 500);
}

// ── Eventos ──────────────────────────────────────────────────────────────────

vendorSelect.addEventListener('change', async () => {
  state.vendorId = vendorSelect.value;
  if (state.section.startsWith('vendor:')) {
    state.section = `vendor:${state.vendorId}`;
    const v = state.vendors.find((x) => x.id === state.vendorId);
    topbarTitle.textContent = v ? v.name : 'Leads';
    syncSidenavActive();
  }
  await loadProspects();
  subscribeVendor(state.vendorId);
});

filtersEl.addEventListener('click', (ev) => {
  const btn = ev.target.closest('.chip');
  if (!btn) return;
  state.filter = btn.dataset.filter;
  filtersEl.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-active', c === btn));
  renderTable();
});

searchInput.addEventListener('input', () => {
  state.search = searchInput.value;
  renderTable();
});

tableHead.addEventListener('click', (ev) => {
  const th = ev.target.closest('th[data-sort]');
  if (!th) return;
  const key = th.dataset.sort;
  if (state.sortKey === key) {
    state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
  } else {
    state.sortKey = key;
    state.sortDir = 'desc';
  }
  renderTable();
});

tbody.addEventListener('click', (ev) => {
  const tr = ev.target.closest('tr[data-id]');
  if (!tr) return;
  openDrawer(tr.dataset.id);
});

document.getElementById('drawer-close').addEventListener('click', closeDrawer);
drawerOverlay.addEventListener('click', (ev) => {
  if (ev.target === drawerOverlay) closeDrawer();
});

document.getElementById('settings-close').addEventListener('click', () => (settingsOverlay.hidden = true));
settingsOverlay.addEventListener('click', (ev) => {
  if (ev.target === settingsOverlay) settingsOverlay.hidden = true;
});
settingsForm.addEventListener('submit', saveSettings);

document.getElementById('create-vendor-btn').addEventListener('click', () => {
  document.getElementById('vendor-modal-title').textContent = 'Agregar canal';
  vendorForm.reset();
  vendorStatus.textContent = '';
  updateVendorFormConnectionType();
  vendorOverlay.hidden = false;
});
document.getElementById('vendor-modal-close').addEventListener('click', closeVendorModal);
document.getElementById('vf-qr-cancel').addEventListener('click', closeVendorModal);
vendorOverlay.addEventListener('click', (ev) => {
  if (ev.target === vendorOverlay) closeVendorModal();
});
vendorForm.addEventListener('submit', createVendor);
vendorConnectionType.addEventListener('change', updateVendorFormConnectionType);
document.querySelectorAll('.conn-card').forEach((card) => {
  card.addEventListener('click', () => {
    if (vendorConnectionType.value === card.dataset.type) return;
    vendorConnectionType.value = card.dataset.type;
    vendorConnectionType.dispatchEvent(new Event('change'));
  });
});
vendorManual.addEventListener('toggle', updateVendorFormConnectionType);
vendorFbConnectBtn.addEventListener('click', () => connectVendorWithFacebook(false));
vendorFbCoexistBtn.addEventListener('click', () => connectVendorWithFacebook(true));

document.getElementById('create-agent-btn').addEventListener('click', () => openAgentModal());
document.getElementById('create-agent-btn-config').addEventListener('click', () => openAgentModal());
document.getElementById('agent-modal-close').addEventListener('click', () => (agentOverlay.hidden = true));
agentOverlay.addEventListener('click', (ev) => {
  if (ev.target === agentOverlay) agentOverlay.hidden = true;
});
agentForm.addEventListener('submit', createAgent);

document.getElementById('assign-modal-close').addEventListener('click', () => (assignOverlay.hidden = true));
assignOverlay.addEventListener('click', (ev) => {
  if (ev.target === assignOverlay) assignOverlay.hidden = true;
});
assignForm.addEventListener('submit', saveAssign);

// ── Estado rápido del vendedor (selector en el topbar) ───────────────────────
// "Quién soy" sale de la sesión (profiles.agent_id). Un admin sin fila de
// vendedor no tiene selector.

const statusPillWrap = document.getElementById('status-pill-wrap');
const statusPillTrigger = document.getElementById('status-pill-trigger');
const statusPillDot = document.getElementById('status-pill-dot');
const statusPillLabel = document.getElementById('status-pill-label');
const statusPillPanel = document.getElementById('status-pill-panel');

function myAgent() {
  const id = state.me?.agent?.id;
  return id ? state.agents.find((a) => a.id === id) || null : null;
}

function renderStatusPill() {
  const agent = myAgent();
  statusPillWrap.hidden = !agent;
  if (!agent) return;
  const meta = AGENT_STATUS_META[agent.status] ?? AGENT_STATUS_META.fuera_de_atencion;
  statusPillDot.style.background = `var(--${meta.color})`;
  statusPillLabel.textContent = meta.label;
}

function renderStatusPanel() {
  const agent = myAgent();
  if (!agent) return;

  statusPillPanel.innerHTML = `
    <div class="status-menu-title">Cambiar estado</div>
    ${MANUAL_STATUS_ORDER.map((s) => {
      const meta = AGENT_STATUS_META[s];
      const isActive = agent.status === s;
      return `
        <button type="button" class="status-menu-option ${isActive ? 'is-active' : ''}" data-set-status="${s}">
          <span class="status-menu-icon-box" style="background:var(--${meta.color}-bg)">${meta.icon}</span>
          <span class="status-menu-text">
            <strong>${escapeHtml(meta.label)}</strong>
            <span class="muted">${escapeHtml(meta.desc)}</span>
          </span>
          ${isActive ? '<span class="status-menu-check">✓</span>' : `<span class="status-menu-swatch" style="background:var(--${meta.color})"></span>`}
        </button>
      `;
    }).join('')}
  `;
}

function openStatusPanel() {
  renderStatusPanel();
  statusPillPanel.hidden = false;
}
function closeStatusPanel() {
  statusPillPanel.hidden = true;
}

statusPillTrigger.addEventListener('click', (ev) => {
  ev.stopPropagation();
  if (statusPillPanel.hidden) openStatusPanel();
  else closeStatusPanel();
});

statusPillPanel.addEventListener('click', async (ev) => {
  const setStatus = ev.target.closest('[data-set-status]');
  if (setStatus) {
    const agent = myAgent();
    if (!agent) return;
    closeStatusPanel();
    await setAgentStatus(agent.id, setStatus.dataset.setStatus);
    renderStatusPill();
  }
});

document.addEventListener('click', (ev) => {
  if (!statusPillPanel.hidden && !statusPillWrap.contains(ev.target)) closeStatusPanel();
});

// ── Sesión, permisos y login ─────────────────────────────────────────────────

const shellEl = document.querySelector('.shell');
const loginScreen = document.getElementById('login-screen');
const loginForm = document.getElementById('login-form');
const loginStatus = document.getElementById('login-status');
const loginModesEl = document.getElementById('login-modes');
const loginEmpresaFields = document.getElementById('login-empresa-fields');
const loginVendedorFields = document.getElementById('login-vendedor-fields');
const blockedScreen = document.getElementById('blocked-screen');
let loginMode = 'empresa';

function can(perm) {
  const me = state.me;
  if (!me) return false;
  return me.isAdmin || me.permissions.has(perm);
}

// Oculta todo lo marcado con data-perm / data-perm-any que el usuario no
// tenga. Los admins pasan todo.
function applyPermissionGating() {
  document.querySelectorAll('[data-perm]').forEach((el) => {
    el.hidden = !can(el.dataset.perm);
  });
  document.querySelectorAll('[data-perm-any]').forEach((el) => {
    el.hidden = !el.dataset.permAny.split(/\s+/).some(can);
  });
  // Secciones no contratadas por la empresa.
  document.querySelectorAll('#sidenav [data-section]').forEach((el) => {
    if (PLAN_SECTION_KEYS.includes(el.dataset.section) && !sectionEnabled(el.dataset.section)) el.hidden = true;
  });
  document.getElementById('nav-empresas').hidden = !state.me?.isSuperAdmin;
  const canalesSection = document.getElementById('sidenav-canales-section');
  canalesSection.hidden = !canalesSection.querySelector('.sidenav-item:not([hidden])');
}

async function authHeaders() {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Tu sesión expiró. Vuelve a iniciar sesión.');
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY };
}

async function callAdminUsers(action, payload = {}) {
  const resp = await fetch(`${FUNCTIONS_URL}/admin-users`, {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify({ action, ...payload }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || json.error) throw new Error(json.error || `HTTP ${resp.status}`);
  return json;
}

function showScreen(which) {
  loginScreen.hidden = which !== 'login';
  blockedScreen.hidden = which !== 'blocked';
  shellEl.hidden = which !== 'app';
}

function showBlocked(title, text) {
  document.getElementById('blocked-title').textContent = title;
  document.getElementById('blocked-text').textContent = text;
  showScreen('blocked');
}

function setLoginStatus(text, isError = false) {
  loginStatus.textContent = text;
  loginStatus.className = `settings-status${isError ? ' err' : ''}`;
}

function setLoginMode(mode) {
  loginMode = mode;
  loginModesEl.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-active', c.dataset.loginMode === mode));
  loginEmpresaFields.hidden = mode !== 'empresa';
  loginVendedorFields.hidden = mode !== 'vendedor';
  const hintEl = document.getElementById('login-hint-text');
  if (hintEl) {
    hintEl.innerHTML = mode === 'empresa'
      ? 'Acceso como <strong>Empresa</strong>: usa tu correo y contraseña registrados.'
      : 'Acceso como <strong>Vendedor</strong>: usa tu número de WhatsApp y contraseña asignada.';
  }
  setLoginStatus('');
}

loginModesEl.addEventListener('click', (ev) => {
  const btn = ev.target.closest('.chip[data-login-mode]');
  if (btn) setLoginMode(btn.dataset.loginMode);
});

// Botón "Ver" de los formularios de alta (Nueva empresa, Nuevo usuario): muestra u oculta la contraseña escrita.
document.addEventListener('click', (ev) => {
  const btn = ev.target instanceof Element ? ev.target.closest('.pw-peek') : null;
  if (!btn) return;
  const input = btn.parentElement?.querySelector('input');
  if (!input) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.textContent = show ? 'Ocultar' : 'Ver';
});

const togglePassBtn = document.getElementById('btn-toggle-password');
const passInput = document.getElementById('login-password-input');
if (togglePassBtn && passInput) {
  togglePassBtn.addEventListener('click', () => {
    const isPass = passInput.type === 'password';
    passInput.type = isPass ? 'text' : 'password';
    const eyeOpen = togglePassBtn.querySelector('.eye-open');
    const eyeClosed = togglePassBtn.querySelector('.eye-closed');
    if (eyeOpen) eyeOpen.style.display = isPass ? 'none' : 'block';
    if (eyeClosed) eyeClosed.style.display = isPass ? 'block' : 'none';
  });
}

loginForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const fd = new FormData(loginForm);
  const password = String(fd.get('password') ?? '');
  let email;
  if (loginMode === 'empresa') {
    email = String(fd.get('email') ?? '').trim().toLowerCase();
    if (!email) return setLoginStatus('Escribe tu correo.', true);
  } else {
    const e164 = normalizePhone(fd.get('dial'), fd.get('phone'));
    if (!e164) return setLoginStatus('Número inválido: elige tu país y escribe el número sin el código.', true);
    email = vendorLoginEmail(e164);
  }
  if (!password) return setLoginStatus('Escribe tu contraseña.', true);

  setLoginStatus('Ingresando…');
  state.loginModeAttempt = loginMode;
  const submitBtn = document.getElementById('login-submit-btn');
  const submitLabel = submitBtn.querySelector('span');
  const labelText = submitLabel.textContent;
  submitBtn.disabled = true;
  submitLabel.textContent = 'Ingresando…';
  let data;
  let error;
  try {
    // Si Auth no responde (red caída, pestaña con el bloqueo de sesión), no
    // dejar la pantalla muda: a los 15 s se avisa.
    ({ data, error } = await Promise.race([
      supabase.auth.signInWithPassword({ email, password }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 15000)),
    ]));
  } catch (err) {
    error = err;
  } finally {
    submitBtn.disabled = false;
    submitLabel.textContent = labelText;
  }
  if (error || !data?.session) {
    state.loginModeAttempt = null;
    const raw = error?.message ?? '';
    const msg = /invalid login credentials/i.test(raw)
      ? loginMode === 'empresa'
        ? 'Correo o contraseña incorrectos.'
        : 'Número o contraseña incorrectos.'
      : raw === 'timeout'
        ? 'El servidor no responde. Revisa tu conexión, cierra otras pestañas de este panel y vuelve a intentar.'
        : /failed to fetch|network/i.test(raw)
          ? 'Sin conexión con el servidor. Revisa tu internet e intenta de nuevo.'
          : `No se pudo iniciar sesión: ${raw || 'error desconocido'}`;
    return setLoginStatus(msg, true);
  }
  await bootstrapSession(data.session);
});

// Carga el perfil de la sesión y arranca la app (o muestra por qué no puede).
async function bootstrapSession(session) {
  const loadProfile = () => supabase
    .from('profiles')
    .select('*, organization:organizations(id, name, is_active, max_channels, max_agents, plan_expires_at, enabled_sections), agent:agents(*, role:roles(id, name, permissions))')
    .eq('id', session.user.id)
    .maybeSingle();

  let { data: profile, error } = await loadProfile();
  // "JWT issued at future": el reloj de un nodo de Supabase va unos segundos atrás del que emitió el token.
  // Se corrige solo en segundos, así que se reintenta antes de mostrar el error.
  for (let i = 0; error && /issued at future|fetch|network/i.test(error.message) && i < 3; i++) {
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    // Un token nuevo trae otra hora de emisión: si el guardado quedó "en el futuro", se reemplaza.
    if (/issued at future/i.test(error.message)) await supabase.auth.refreshSession().catch(() => {});
    ({ data: profile, error } = await loadProfile());
  }

  if (error) {
    showBlocked('No se pudo cargar tu perfil', error.message);
    const retry = document.getElementById('blocked-retry-btn');
    retry.hidden = false;
    retry.onclick = () => {
      retry.hidden = true;
      bootstrapSession(session);
    };
    return;
  }
  document.getElementById('blocked-retry-btn').hidden = true;
  if (!profile) {
    showBlocked('Sin acceso', 'Tu usuario existe pero no está vinculado a ninguna empresa. Contacta al administrador de la plataforma.');
    return;
  }
  if (!profile.is_active || !profile.organization?.is_active) {
    showBlocked('Acceso deshabilitado', profile.is_active ? 'Tu empresa está desactivada.' : 'Tu usuario fue desactivado. Contacta al administrador de tu empresa.');
    return;
  }
  const planEnd = profile.organization?.plan_expires_at;
  if (planEnd && !profile.is_super_admin && daysUntil(planEnd) < 0) {
    showBlocked('Plan vencido', `El plan de tu empresa venció el ${fmtPlanDate(planEnd)}. Contacta al administrador de la plataforma para renovarlo.`);
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  if (profile.user_type === 'vendedor' && profile.agent?.access_expires_at && profile.agent.access_expires_at < today) {
    showBlocked('Acceso vencido', `Tu acceso venció el ${profile.agent.access_expires_at}. Pide a tu empresa que lo renueve.`);
    return;
  }

  // La pestaña de login debe coincidir con el tipo de cuenta.
  const attempt = state.loginModeAttempt;
  state.loginModeAttempt = null;
  if (attempt && (attempt === 'empresa') !== (profile.user_type === 'admin')) {
    await supabase.auth.signOut();
    showScreen('login');
    setLoginStatus(
      profile.user_type === 'admin'
        ? 'Esta cuenta es de empresa: ingresa por la pestaña “Empresa” con tu correo.'
        : 'Esta cuenta es de vendedor: ingresa por la pestaña “Vendedor” con tu número.',
      true
    );
    return;
  }

  const isAdmin = profile.user_type === 'admin' || profile.is_super_admin;
  state.me = {
    user: session.user,
    profile,
    organization: profile.organization,
    agent: profile.agent,
    isAdmin,
    isSuperAdmin: Boolean(profile.is_super_admin),
    permissions: new Set(isAdmin ? ALL_PERMISSION_KEYS : (profile.agent?.role?.permissions ?? [])),
  };

  applyPermissionGating();
  renderAccountChip();
  renderPlanBanner();
  showScreen('app');
  await startApp();
}

function renderAccountChip() {
  const me = state.me;
  const name = me?.profile?.full_name || me?.agent?.name || me?.user?.email || '—';
  const sub = !me
    ? '—'
    : me.profile.user_type === 'vendedor'
      ? `${me.organization?.name ?? ''} · ${me.profile.phone ?? ''}`
      : `${me.organization?.name ?? ''} · ${me.user.email ?? ''}`;
  document.getElementById('account-name').textContent = name;
  document.getElementById('account-email').textContent = sub;
  document.getElementById('account-avatar').textContent = initials(name);
}

document.getElementById('open-account-settings-btn').addEventListener('click', () => {
  setSection('configuracion');
});

async function signOutAndReload() {
  await supabase.auth.signOut();
  location.reload();
}

document.getElementById('logout-btn').addEventListener('click', async () => {
  if (!await confirmDialog('¿Cerrar sesión?')) return;
  signOutAndReload();
});
document.getElementById('blocked-logout-btn').addEventListener('click', signOutAndReload);

document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  if (!drawerOverlay.hidden) closeDrawer();
  if (!settingsOverlay.hidden) settingsOverlay.hidden = true;
  if (!vendorOverlay.hidden) closeVendorModal();
  if (!agentOverlay.hidden) agentOverlay.hidden = true;
  if (!assignOverlay.hidden) assignOverlay.hidden = true;
  if (!roleOverlay.hidden) roleOverlay.hidden = true;
  if (!orgOverlay.hidden) orgOverlay.hidden = true;
  if (!statusPillPanel.hidden) closeStatusPanel();
  if (!customfieldOverlay.hidden) customfieldOverlay.hidden = true;
  if (!exportOverlay.hidden) exportOverlay.hidden = true;
  if (!newChatOverlay.hidden) newChatOverlay.hidden = true;
  if (!productOverlay.hidden) closeProductModal();
  if (!autofillOverlay.hidden) closeAutofillModal();
  if (!catalogOverlay.hidden) closeCatalogModal();
  if (!catalogAnalyzeOverlay.hidden) closeCatalogAnalyzeModal();
  if (!automationTemplateOverlay.hidden) closeAutomationTemplatePicker();
  if (!automationEditorOverlay.hidden) closeAutomationEditor();
  if (!automationAudienceOverlay.hidden) closeAudienceStep();
  if (!availAssignOverlay.hidden) availAssignOverlay.hidden = true;
});

// ── Init ─────────────────────────────────────────────────────────────────────

async function startApp() {
  await Promise.all([loadAgents(), loadVendors(), loadCustomFields(), loadRoles(), loadStages()]);
  setSection(defaultSection());
  if (can('agenda.view_priority_queue') && sectionEnabled('agenda')) loadAgenda().catch(() => {});
  if (state.vendorId) {
    await loadProspects();
    subscribeVendor(state.vendorId);
  } else {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="9">${
      state.me.isAdmin ? 'No hay canales configurados todavía.' : 'Todavía no tienes un canal asignado. Pide a tu empresa que te asigne uno.'
    }</td></tr>`;
  }
}

// ── Agenda inteligente ───────────────────────────────────────────────────────
// Todo sale de la base: prospect_inbox (último mensaje y canal), prospects (urgencia,
// posponer/atendido) y appointments. La prioridad se calcula aquí con cuatro señales
// 0-100: urgencia (calificación y horizonte), valor (presupuesto frente al mayor de la
// cola), frescura (cuánto hace que escribió) y momentum (score de la IA).

const agendaState = {
  rows: [], // leads visibles (inbox + campos de agenda)
  queue: [], // leads en cola, ya ordenados por prioridad
  appts: [],
  tasks: [], // tareas pendientes para hoy (incluye vencidas)
  focusId: null,
  day: startOfDay(new Date()),
  filter: 'todos',
  showAll: false,
  calMonth: startOfDay(new Date()),
  editingApptId: null,
  channel: null,
};

const agKpisEl = document.getElementById('ag-kpis');
const agFocusEl = document.getElementById('ag-focus');
const agQueueEl = document.getElementById('ag-queue');
const agPendingEl = document.getElementById('ag-pending');
const agDayEl = document.getElementById('ag-day');
const agDateLabelEl = document.getElementById('ag-date-label');
const agBadgeEl = document.getElementById('nav-agenda-badge');
const agApptOverlay = document.getElementById('ag-appt-overlay');
const agApptForm = document.getElementById('ag-appt-form');
const agApptStatus = document.getElementById('ag-appt-status');
const agCalOverlay = document.getElementById('ag-cal-overlay');

function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
const sameDay = (a, b) => startOfDay(a).getTime() === startOfDay(b).getTime();
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function agTimeAgo(ts) {
  const min = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 60000));
  if (min < 1) return 'hace un momento';
  if (min < 60) return `hace ${min} min`;
  if (min < 1440) return `hace ${Math.round(min / 60)} h`;
  return `hace ${Math.round(min / 1440)} d`;
}

function agTime(ts) {
  return new Date(ts).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit', hour12: true });
}

const MONEY_PREFIX = { PEN: 'S/', USD: 'US$', MXN: 'MX$', EUR: '€' };
function agMoney(n, currency) {
  const prefix = MONEY_PREFIX[currency] ?? 'S/';
  return `${prefix} ${Math.round(n).toLocaleString('es-PE')}`;
}

function agDisplayName(r) {
  return r.nombre || r.phone;
}

function agFormatPhone(phone) {
  const d = String(phone).replace(/\D/g, '');
  return d.length > 9 ? `+${d.slice(0, d.length - 9)} ${d.slice(-9, -6)} ${d.slice(-6, -3)} ${d.slice(-3)}` : `+${d}`;
}

const heatOf = (r) => (r.label === 'CALIFICADO' ? 'caliente' : r.label === 'TIBIO' ? 'tibio' : 'frio');

// ── Carga ────────────────────────────────────────────────────────────────────

async function loadAgenda() {
  const since = new Date(Date.now() - 40 * 86400000).toISOString();
  const endOfToday = new Date(startOfDay(new Date()).getTime() + 86400000).toISOString();
  const [inbox, extra, appts, tasks] = await Promise.all([
    supabase.from('prospect_inbox').select('*'),
    supabase.from('prospects').select('id, calif_urgencia, snoozed_until, attended_at, fichas_vistas, memoria, custom_field_values'),
    supabase.from('appointments').select('*').neq('status', 'cancelada').gte('scheduled_at', since).order('scheduled_at'),
    supabase.from('tasks').select('*').eq('status', 'pendiente').lt('due_at', endOfToday).order('due_at').limit(100),
  ]);
  if (tasks.error) console.error('Error cargando tareas:', tasks.error.message);
  agendaState.tasks = tasks.data ?? [];
  const error = inbox.error || extra.error || appts.error;
  if (error) {
    agFocusEl.innerHTML = `<p class="muted">No se pudo cargar la agenda: ${escapeHtml(error.message)}</p>`;
    return;
  }
  const extraById = new Map(extra.data.map((p) => [p.id, p]));
  agendaState.rows = inbox.data.map((r) => ({ ...r, ...(extraById.get(r.id) ?? {}) }));
  agendaState.appts = appts.data;
  computeAgendaQueue();
  renderAgenda();
  subscribeAgenda();
}

function subscribeAgenda() {
  if (agendaState.channel) return;
  const refresh = () => {
    if (state.section === 'agenda') loadAgenda();
  };
  agendaState.channel = supabase
    .channel('agenda')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'appointments' }, refresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'prospects' }, refresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'tasks' }, refresh)
    .subscribe();
}

// ── Prioridad ────────────────────────────────────────────────────────────────

function computeAgendaQueue() {
  const now = Date.now();
  const open = agendaState.rows.filter((r) => {
    if (r.label === 'DESCARTADO' || isVenta(r)) return false;
    if (r.snoozed_until && new Date(r.snoozed_until).getTime() > now) return false;
    const lastAt = r.last_message_at ? new Date(r.last_message_at).getTime() : 0;
    if (r.attended_at && new Date(r.attended_at).getTime() >= lastAt) return false;
    return true;
  });
  const maxBudget = Math.max(0, ...open.map((r) => Number(r.presupuesto) || 0));

  for (const r of open) {
    const hours = r.horizonte_meses;
    const urgencia = r.calif_urgencia
      ? Math.min(100, (r.calif_urgencia / 25) * 100)
      : hours == null ? 0 : hours <= 2 ? 100 : hours <= 6 ? 60 : hours <= 12 ? 30 : 0;
    const valor = maxBudget ? Math.round(((Number(r.presupuesto) || 0) / maxBudget) * 100) : 0;
    const refTs = r.last_message_at ?? r.created_at;
    const mins = (now - new Date(refTs).getTime()) / 60000;
    const frescura = mins <= 5 ? 100 : mins <= 60 ? 80 : mins <= 1440 ? 50 : mins <= 4320 ? 25 : 0;
    // Abrir fichas con seguimiento calienta al lead aunque la IA no haya subido su score.
    const momentum = Math.max(0, Math.min(100, (r.score ?? 0) + (r.fichas_vistas ?? 0) * 10));
    r.signals = { urgencia: Math.round(urgencia), valor, frescura, momentum };
    r.priority = Math.round(urgencia * 0.35 + valor * 0.25 + frescura * 0.25 + momentum * 0.15);
    r.reasons = agReasons(r, mins);
  }
  open.sort((a, b) => b.priority - a.priority || new Date(b.last_message_at ?? 0) - new Date(a.last_message_at ?? 0));
  agendaState.queue = open;
  if (!open.some((r) => r.id === agendaState.focusId)) agendaState.focusId = open[0]?.id ?? null;
}

function agReasons(r, mins) {
  const out = [];
  if (mins <= 5) out.push(['⏱', 'Lead recién entrado', 'ventana crítica de los primeros 5 minutos']);
  else if (r.last_message_role === 'user') out.push(['💬', 'Esperando respuesta', `escribió ${agTimeAgo(r.last_message_at)}`]);
  if (r.label === 'CALIFICADO') out.push(['🔥', 'Lead caliente', `calificado por la IA con score ${r.score ?? 0}/100`]);
  if (r.horizonte_meses != null && r.horizonte_meses <= 3) out.push(['⚡', 'Urgencia alta', `quiere cerrar en ${r.horizonte_meses} ${r.horizonte_meses === 1 ? 'mes' : 'meses'}`]);
  if (r.fichas_vistas) out.push(['👀', 'Vio fichas de propiedades', `${r.fichas_vistas} ${r.fichas_vistas === 1 ? 'visita' : 'visitas'} a los links enviados`]);
  if (r.presupuesto) out.push(['💰', 'Presupuesto definido', agMoney(r.presupuesto, r.presupuesto_moneda)]);
  const pending = agendaState.appts.find((a) => a.prospect_id === r.id && a.status === 'por_confirmar');
  if (pending) out.push(['🗓', 'Cita por confirmar', `${agTimeAgo(pending.created_at)} la IA la detectó`]);
  if (!out.length) out.push(['📌', 'Seguimiento pendiente', `última actividad ${agTimeAgo(r.last_message_at ?? r.created_at)}`]);
  return out.slice(0, 3);
}

// ── Render ───────────────────────────────────────────────────────────────────

function renderAgenda() {
  agDateLabelEl.textContent = capitalize(agendaState.day.toLocaleDateString('es-PE', { weekday: 'long', day: 'numeric', month: 'long' }));
  renderAgendaKpis();
  renderAgendaFocus();
  renderAgendaQueue();
  renderAgendaTasks();
  renderAgendaPending();
  renderAgendaDay();
  const n = agendaState.queue.length;
  agBadgeEl.textContent = n;
  agBadgeEl.hidden = !n;
}

function renderAgendaKpis() {
  const q = agendaState.queue;
  const hot = q.filter((r) => heatOf(r) === 'caliente').length;
  const today = agendaState.appts.filter((a) => a.status !== 'por_confirmar' && sameDay(a.scheduled_at, new Date()));
  const pending = agendaState.appts.filter((a) => a.status === 'por_confirmar');
  const upcoming = today.find((a) => new Date(a.scheduled_at) > new Date());

  // "En juego": suma de presupuestos de la cola, en la moneda que más se repite.
  const byCurrency = {};
  for (const r of q) if (r.presupuesto) byCurrency[r.presupuesto_moneda || 'PEN'] = (byCurrency[r.presupuesto_moneda || 'PEN'] ?? 0) + Number(r.presupuesto);
  const [cur, total] = Object.entries(byCurrency).sort((a, b) => b[1] - a[1])[0] ?? ['PEN', 0];

  const cards = [
    ['≡', q.length, 'Leads en cola', hot ? `${hot} ${hot === 1 ? 'caliente' : 'calientes'}` : 'Ninguno caliente todavía'],
    ['🗓', today.length, 'Citas de hoy', upcoming ? `Próxima a las ${agTime(upcoming.scheduled_at)}` : today.length ? 'Ya pasaron' : 'Sin citas agendadas'],
    ['❗', pending.length, 'Por confirmar', 'Detectadas por IA'],
    ['💼', agMoney(total, cur), 'En juego hoy', 'Suma de montos en cola'],
  ];
  agKpisEl.innerHTML = cards
    .map(
      ([icon, value, label, sub]) => `
      <div class="ag-kpi">
        <span class="ag-kpi-icon">${icon}</span>
        <div><div class="ag-kpi-top"><b>${value}</b> ${label}</div><div class="ag-kpi-sub">${escapeHtml(sub)}</div></div>
      </div>`
    )
    .join('');
}

function agRing(value) {
  const r = 30;
  const c = 2 * Math.PI * r;
  return `<svg class="ag-ring" viewBox="0 0 72 72" aria-hidden="true">
    <circle cx="36" cy="36" r="${r}" fill="none" stroke="var(--border)" stroke-width="6"/>
    <circle cx="36" cy="36" r="${r}" fill="none" stroke="var(--brand)" stroke-width="6" stroke-linecap="round"
      stroke-dasharray="${(c * value) / 100} ${c}" transform="rotate(-90 36 36)"/>
    <text x="36" y="42" text-anchor="middle" class="ag-ring-num">${value}</text></svg>`;
}

function renderAgendaFocus() {
  const q = agendaState.queue;
  const idx = q.findIndex((r) => r.id === agendaState.focusId);
  const r = q[idx];
  if (!r) {
    agFocusEl.innerHTML = '<div class="ag-empty"><b>Todo al día 🎉</b><p>No tienes leads pendientes en la cola. Cuando llegue un mensaje nuevo aparecerá aquí.</p></div>';
    return;
  }
  const s = r.signals;
  const bar = (label, v) => `<div class="ag-bar"><div class="ag-bar-top"><span>${label}</span><b>${v}</b></div><div class="ag-bar-track"><div style="width:${v}%"></div></div></div>`;
  const digits = String(r.phone).replace(/\D/g, '');
  agFocusEl.innerHTML = `
    <div class="ag-focus-head">
      <span class="ag-eyebrow">⚡ SIGUIENTE MEJOR ACCIÓN</span>
      <div class="ag-pager"><button type="button" data-ag-focus="-1" ${idx === 0 ? 'disabled' : ''}>‹</button><span>${idx + 1} de ${q.length}</span><button type="button" data-ag-focus="1" ${idx === q.length - 1 ? 'disabled' : ''}>›</button></div>
    </div>
    <div class="ag-focus-body">
      <div class="ag-focus-lead">
        <div class="ag-lead-top">
          <span class="ag-avatar ag-avatar-lg">${escapeHtml(digits.slice(0, 2) || '?')}</span>
          <div>
            <div class="ag-lead-name">${escapeHtml(agDisplayName(r))} <span class="ag-chip">${escapeHtml(etapaLabel(r.etapa))}</span></div>
            <div class="ag-lead-meta">${escapeHtml(agFormatPhone(r.phone))} · 💬 ${escapeHtml(r.vendor_name ?? '')}</div>
          </div>
        </div>
        <div class="ag-chips">
          <span class="ag-chip">🧠 Score ${r.score ?? 0}</span>
          ${r.zona ? `<span class="ag-chip">📍 ${escapeHtml(r.zona)}</span>` : ''}
          ${r.presupuesto ? `<span class="ag-chip">💰 ${agMoney(r.presupuesto, r.presupuesto_moneda)}</span>` : ''}
        </div>
        <div class="ag-why-title">POR QUÉ AHORA</div>
        ${r.reasons.map(([i, b, t]) => `<div class="ag-why"><span>${i}</span><div><b>${escapeHtml(b)}:</b> ${escapeHtml(t)}</div></div>`).join('')}
        ${agFichaSnippet(r)}
        ${r.last_message ? `<div class="ag-last">“${escapeHtml(String(r.last_message).slice(0, 140))}”</div>` : ''}
      </div>
      <div class="ag-focus-score">
        <div class="ag-priority">${agRing(r.priority)}<div><b>Prioridad</b><div class="ag-kpi-sub">#${idx + 1} de tu cola hoy</div></div></div>
        ${bar('Urgencia', s.urgencia)}${bar('Valor', s.valor)}${bar('Frescura', s.frescura)}${bar('Momentum', s.momentum)}
      </div>
    </div>
    <div class="ag-actions" data-id="${r.id}">
      <button type="button" class="ag-btn-primary" data-ag-act="open">💬 Abrir conversación</button>
      <a class="ag-btn" href="tel:+${digits}">📞 Llamar</a>
      <button type="button" class="ag-btn" data-ag-act="schedule" ${can('agenda.manage') ? '' : 'hidden'}>🗓 Agendar cita</button>
      <button type="button" class="ag-btn" data-ag-act="attended">✓ Atendido</button>
      <span class="ag-snooze-wrap">
        <button type="button" class="ag-btn ag-btn-sq" data-ag-act="snooze-menu" title="Posponer" aria-label="Posponer">⏰</button>
        <div class="ag-snooze-menu" hidden>
          <button type="button" data-ag-snooze="1">1 hora</button>
          <button type="button" data-ag-snooze="3">3 horas</button>
          <button type="button" data-ag-snooze="tomorrow">Mañana 9:00</button>
        </div>
      </span>
    </div>`;
}

function renderAgendaQueue() {
  const all = agendaState.queue;
  const count = (h) => all.filter((r) => heatOf(r) === h).length;
  const tabs = [['todos', 'Todos', all.length], ['caliente', 'Calientes', count('caliente')], ['tibio', 'Tibios', count('tibio')], ['frio', 'Fríos', count('frio')]];
  const list = agendaState.filter === 'todos' ? all : all.filter((r) => heatOf(r) === agendaState.filter);
  const shown = agendaState.showAll ? list : list.slice(0, 6);
  agQueueEl.innerHTML = `
    <div class="ag-queue-head">
      <h3>Cola priorizada <span class="ag-count">${all.length}</span></h3>
      <div class="ag-tabs">${tabs.map(([k, l, n]) => `<button type="button" class="${agendaState.filter === k ? 'is-active' : ''}" data-ag-filter="${k}">${l} <span>${n}</span></button>`).join('')}</div>
    </div>
    ${list.length ? `
    <div class="ag-table">
      <div class="ag-row ag-row-head"><span>#</span><span>LEAD</span><span>ETAPA</span><span>PRIORIDAD</span><span></span></div>
      ${shown.map((r) => {
        const pos = all.indexOf(r) + 1;
        const digits = String(r.phone).replace(/\D/g, '');
        return `<div class="ag-row ${r.id === agendaState.focusId ? 'is-focus' : ''}" data-id="${r.id}">
          <span class="ag-pos">${pos}</span>
          <span class="ag-lead-cell"><span class="ag-avatar">${escapeHtml(digits.slice(0, 2) || '?')}</span>
            <span><b>${escapeHtml(agDisplayName(r))}</b>${r.id === agendaState.focusId ? ' <span class="ag-focus-tag">EN FOCO</span>' : ''}<small>${escapeHtml(r.reasons[0][1])}: ${escapeHtml(r.reasons[0][2])}</small></span></span>
          <span><span class="ag-chip">${escapeHtml(etapaLabel(r.etapa))}</span></span>
          <span class="ag-prio"><b>${r.priority}</b><i><u style="width:${r.priority}%"></u></i></span>
          <span class="ag-row-actions"><button type="button" class="ag-btn ag-btn-sq" data-ag-row="open" title="Abrir conversación" aria-label="Abrir conversación">💬</button><button type="button" class="ag-btn ag-btn-sq" data-ag-row="attended" title="Marcar como atendido" aria-label="Marcar como atendido">✓</button></span>
        </div>`;
      }).join('')}
    </div>
    ${list.length > 6 ? `<button type="button" class="ag-more" data-ag-more>${agendaState.showAll ? 'Ver menos' : `Ver ${list.length - 6} leads más`} ${agendaState.showAll ? '⌃' : '⌄'}</button>` : ''}`
    : '<div class="ag-empty"><p>No hay leads en esta categoría.</p></div>'}`;
}

function agApptName(a) {
  const r = agendaState.rows.find((x) => x.id === a.prospect_id);
  return r ? agDisplayName(r) : 'Lead';
}

// Tareas pendientes para hoy (incluye las vencidas). El asesor ve las de sus leads; el admin, todas.
const agTasksEl = document.getElementById('ag-tasks');
function renderAgendaTasks() {
  const list = agendaState.tasks ?? [];
  const overdue = list.filter((t) => fmtTaskDue(t.due_at).overdue).length;
  agTasksEl.innerHTML = `
    <div class="ag-pending-head ag-tasks-head"><span class="ag-kpi-icon">✅</span><div><b>Tareas de hoy (${list.length})</b><div class="ag-kpi-sub">${overdue ? `${overdue} vencida${overdue === 1 ? '' : 's'} · ` : ''}a quién llamar y por qué</div></div></div>
    <div class="task-list ag-task-list">
      ${list.length
        ? list.map((t) => {
            const r = agendaState.rows.find((x) => x.id === t.prospect_id);
            return taskItemHtml(t, { leadName: r ? `${agDisplayName(r)} · ${agFormatPhone(r.phone)}` : 'Lead' }).replace(
              '<div class="task-body">',
              '<div class="task-body" data-task-open title="Abrir conversación">'
            );
          }).join('')
        : '<p class="muted" style="margin:0;padding:4px 0;">Nada pendiente para hoy 🎉</p>'}
    </div>`;
}
agTasksEl?.addEventListener('click', async (ev) => {
  if (ev.target.closest('[data-task-open]') && !ev.target.closest('[data-task-act]')) {
    const t = (agendaState.tasks ?? []).find((x) => x.id === ev.target.closest('[data-task]')?.dataset.task);
    if (t) agOpenConversation(t.prospect_id);
    return;
  }
  if (await onTaskAction(ev)) loadAgenda();
});

function renderAgendaPending() {
  const pending = agendaState.appts.filter((a) => a.status === 'por_confirmar');
  const manage = can('agenda.manage');
  agPendingEl.hidden = !pending.length;
  if (!pending.length) return;
  agPendingEl.innerHTML = `
    <div class="ag-pending-head"><span class="ag-kpi-icon ag-warn-icon">✨</span><div><b>Por confirmar (${pending.length})</b><div class="ag-kpi-sub">La IA detectó estas citas en conversaciones</div></div></div>
    ${pending.map((a) => {
      const r = agendaState.rows.find((x) => x.id === a.prospect_id);
      const d = new Date(a.scheduled_at);
      const when = sameDay(d, new Date()) ? '' : d.toLocaleDateString('es-PE', { weekday: 'short', day: 'numeric', month: 'short' });
      return `<div class="ag-pend-item" data-appt="${a.id}">
        <div class="ag-pend-time"><b>${agTime(a.scheduled_at).split(' ')[0]}</b><small>${agTime(a.scheduled_at).split(' ').slice(1).join(' ')}</small><small>${escapeHtml(when)}</small></div>
        <div class="ag-pend-body">
          <b>${escapeHtml(a.title)} — ${escapeHtml(agApptName(a))}</b>
          <div class="ag-kpi-sub">${escapeHtml(agFormatPhone(r?.phone ?? ''))} · ${escapeHtml(r?.vendor_name ?? '')}</div>
          ${a.source_quote ? `<div class="ag-quote">“${escapeHtml(a.source_quote)}”</div>` : ''}
          ${manage ? `<div class="ag-pend-actions"><button type="button" class="ag-btn-ok" data-ag-appt="confirm">✓ Confirmar</button><button type="button" class="ag-btn" data-ag-appt="edit">✎ Editar</button><button type="button" class="ag-btn ag-btn-sq" data-ag-appt="cancel" title="Descartar" aria-label="Descartar">✕</button></div>` : ''}
        </div>
      </div>`;
    }).join('')}`;
}

// Estado de la cita frente al lead: si confirmó por WhatsApp o si hay riesgo de ausencia.
function apptBadges(a) {
  if (a.status !== 'confirmada') return '';
  if (a.lead_confirmed_at) return '<div class="appt-badge is-ok">✓ El lead confirmó</div>';
  if (a.no_show_risk) return '<div class="appt-badge is-risk">⚠️ Riesgo de ausencia</div>';
  if (a.reminder_sent_at || a.confirm_sent_at) return '<div class="appt-badge">⏳ Esperando confirmación</div>';
  return '';
}

function renderAgendaDay() {
  const day = agendaState.day;
  const isToday = sameDay(day, new Date());
  const list = agendaState.appts.filter((a) => a.status !== 'por_confirmar' && sameDay(a.scheduled_at, day));
  const manage = can('agenda.manage');
  const title = isToday ? 'Citas de hoy' : `Citas del ${day.toLocaleDateString('es-PE', { day: 'numeric', month: 'long' })}`;
  agDayEl.innerHTML = `
    <div class="ag-day-head"><h3>${title}</h3><span class="ag-count">${list.length}</span></div>
    ${list.length ? list.map((a) => `
      <div class="ag-day-item ${a.status === 'completada' ? 'is-done' : ''}" data-appt="${a.id}">
        <div class="ag-pend-time"><b>${agTime(a.scheduled_at).split(' ')[0]}</b><small>${agTime(a.scheduled_at).split(' ').slice(1).join(' ')}</small></div>
        <div class="ag-pend-body"><b>${escapeHtml(a.title)} — ${escapeHtml(agApptName(a))}</b>${apptBadges(a)}${a.location ? `<div class="ag-kpi-sub">📍 ${escapeHtml(a.location)}</div>` : ''}${a.notes ? `<div class="ag-kpi-sub">${escapeHtml(a.notes)}</div>` : ''}</div>
        ${manage ? `<div class="ag-pend-actions">${a.status === 'completada' ? '<span class="ag-chip">Realizada</span>' : a.status === 'no_asistio' ? '<span class="ag-chip">No asistió</span>' : `<button type="button" class="ag-btn ag-btn-sq" data-ag-appt="done" title="Marcar como realizada" aria-label="Marcar como realizada">✓</button>${new Date(a.scheduled_at) < new Date() ? '<button type="button" class="ag-btn ag-btn-sq" data-ag-appt="noshow" title="No asistió" aria-label="No asistió">🚫</button>' : ''}`}<button type="button" class="ag-btn ag-btn-sq" data-ag-appt="edit" title="Editar" aria-label="Editar">✎</button><button type="button" class="ag-btn ag-btn-sq" data-ag-appt="cancel" title="Cancelar cita" aria-label="Cancelar cita">✕</button></div>` : ''}
      </div>`).join('') : '<div class="ag-empty"><p>Sin citas para este día.</p></div>'}`;
}

// ── Acciones de la cola ──────────────────────────────────────────────────────

async function agUpdateProspect(id, patch) {
  const { error } = await supabase.from('prospects').update(patch).eq('id', id);
  if (error) {
    notify(`No se pudo actualizar: ${error.message}`);
    return false;
  }
  await loadAgenda();
  return true;
}

function agOpenConversation(id) {
  const r = agendaState.rows.find((x) => x.id === id);
  if (r) openDrawer(r);
}

function agSnoozeUntil(kind) {
  if (kind === 'tomorrow') {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    return d;
  }
  return new Date(Date.now() + Number(kind) * 3600000);
}

agFocusEl.addEventListener('click', async (ev) => {
  const pager = ev.target.closest('[data-ag-focus]');
  if (pager) {
    const q = agendaState.queue;
    const i = q.findIndex((r) => r.id === agendaState.focusId) + Number(pager.dataset.agFocus);
    if (q[i]) {
      agendaState.focusId = q[i].id;
      renderAgendaFocus();
      renderAgendaQueue();
    }
    return;
  }
  const snooze = ev.target.closest('[data-ag-snooze]');
  const act = ev.target.closest('[data-ag-act]');
  const id = agendaState.focusId;
  if (snooze) {
    await agUpdateProspect(id, { snoozed_until: agSnoozeUntil(snooze.dataset.agSnooze).toISOString() });
  } else if (act?.dataset.agAct === 'snooze-menu') {
    act.parentElement.querySelector('.ag-snooze-menu').hidden ^= true;
  } else if (act?.dataset.agAct === 'open') {
    agOpenConversation(id);
  } else if (act?.dataset.agAct === 'schedule') {
    openApptModal({ prospectId: id });
  } else if (act?.dataset.agAct === 'attended') {
    await agUpdateProspect(id, { attended_at: new Date().toISOString() });
  }
});

agQueueEl.addEventListener('click', async (ev) => {
  const filter = ev.target.closest('[data-ag-filter]');
  if (filter) {
    agendaState.filter = filter.dataset.agFilter;
    agendaState.showAll = false;
    return renderAgendaQueue();
  }
  if (ev.target.closest('[data-ag-more]')) {
    agendaState.showAll = !agendaState.showAll;
    return renderAgendaQueue();
  }
  const row = ev.target.closest('.ag-row[data-id]');
  if (!row) return;
  const act = ev.target.closest('[data-ag-row]')?.dataset.agRow;
  if (act === 'open') return agOpenConversation(row.dataset.id);
  if (act === 'attended') return agUpdateProspect(row.dataset.id, { attended_at: new Date().toISOString() });
  agendaState.focusId = row.dataset.id;
  renderAgendaFocus();
  renderAgendaQueue();
});

// ── Citas ────────────────────────────────────────────────────────────────────

async function agSetApptStatus(id, status) {
  const { error } = await supabase.from('appointments').update({ status }).eq('id', id);
  if (error) return notify(`No se pudo actualizar la cita: ${error.message}`);
  await loadAgenda();
}

async function onApptClick(ev) {
  const btn = ev.target.closest('[data-ag-appt]');
  const item = ev.target.closest('[data-appt]');
  if (!btn || !item) return;
  const id = item.dataset.appt;
  const act = btn.dataset.agAppt;
  if (act === 'confirm') await agSetApptStatus(id, 'confirmada');
  else if (act === 'done') await agSetApptStatus(id, 'completada');
  else if (act === 'noshow') {
    if (await confirmDialog('¿Marcar que el lead no asistió? Se creará la tarea de reagendar y, si los recordatorios están activos, se le escribirá para reagendar.')) await agSetApptStatus(id, 'no_asistio');
  }
  else if (act === 'cancel') {
    if (await confirmDialog('¿Cancelar esta cita?')) await agSetApptStatus(id, 'cancelada');
  } else if (act === 'edit') openApptModal({ apptId: id });
}
agPendingEl.addEventListener('click', onApptClick);
agDayEl.addEventListener('click', onApptClick);

const toLocalInput = (d) => {
  const x = new Date(d);
  x.setMinutes(x.getMinutes() - x.getTimezoneOffset());
  return x.toISOString().slice(0, 16);
};

// Desde el chat de un lead (lockedLead) el lead va fijo y el modal lista sus citas reales.
function openApptModal({ apptId = null, prospectId = null, lockedLead = null } = {}) {
  const appt = agendaState.appts.find((a) => a.id === apptId);
  agendaState.editingApptId = appt?.id ?? null;
  agendaState.apptFromChat = Boolean(lockedLead);
  document.getElementById('ag-appt-title').textContent = appt ? 'Editar cita' : 'Nueva cita';
  document.getElementById('ag-appt-save').textContent = appt ? 'Guardar' : 'Crear cita';
  const select = document.getElementById('ag-appt-prospect');
  if (lockedLead) {
    select.innerHTML = `<option value="${lockedLead.id}">${escapeHtml(lockedLead.name)}</option>`;
    select.value = lockedLead.id;
  } else {
    const rows = [...agendaState.rows].sort((a, b) => agDisplayName(a).localeCompare(agDisplayName(b)));
    select.innerHTML = rows.map((r) => `<option value="${r.id}">${escapeHtml(agDisplayName(r))} · ${escapeHtml(r.vendor_name ?? '')}</option>`).join('');
    select.value = appt?.prospect_id ?? prospectId ?? rows[0]?.id ?? '';
  }
  select.disabled = Boolean(appt || lockedLead);
  agApptForm.elements.title.value = appt?.title ?? '';
  const base = lockedLead ? new Date() : new Date(agendaState.day);
  if (sameDay(base, new Date())) base.setTime(Date.now() + 3600000);
  else base.setHours(10, 0, 0, 0);
  base.setMinutes(0, 0, 0);
  const [date, time] = toLocalInput(appt?.scheduled_at ?? base).split('T');
  agApptForm.elements.date.value = date;
  agApptForm.elements.time.value = time;
  agApptForm.elements.duration.value = String(appt?.duration_minutes ?? 60);
  agApptForm.elements.notes.value = appt?.notes ?? '';
  agApptForm.elements.location.value = appt?.location ?? '';
  agApptStatus.textContent = '';
  renderLeadApptList(lockedLead?.id ?? null);
  agApptOverlay.hidden = false;
  agApptForm.elements.title.focus();
}

const APPT_STATUS_LABEL = { por_confirmar: 'Por confirmar', confirmada: 'Confirmada', completada: 'Realizada', no_asistio: 'No asistió' };

// Citas reales de este lead (no canceladas), de la base de datos.
async function renderLeadApptList(prospectId) {
  const box = document.getElementById('ag-appt-lead-list');
  box.hidden = !prospectId;
  if (!prospectId) return;
  box.innerHTML = '<p class="muted">Cargando citas de este lead…</p>';
  const { data, error } = await supabase
    .from('appointments')
    .select('id, title, scheduled_at, duration_minutes, status, notes')
    .eq('prospect_id', prospectId)
    .neq('status', 'cancelada')
    .order('scheduled_at', { ascending: false })
    .limit(10);
  if (state.channelActiveProspectId !== prospectId || agApptOverlay.hidden) return;
  if (error) {
    box.innerHTML = `<p class="muted">No se pudieron cargar las citas: ${escapeHtml(error.message)}</p>`;
    return;
  }
  const when = (d) => new Date(d).toLocaleString('es-PE', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  box.innerHTML =
    `<div class="ag-appt-list-title">Citas de este lead</div>` +
    (data.length
      ? data
          .map(
            (a) => `<div class="ag-appt-list-item" data-lead-appt="${a.id}">
              <span><b>${escapeHtml(a.title)}</b><small>${escapeHtml(when(a.scheduled_at))} · ${a.duration_minutes} min · ${APPT_STATUS_LABEL[a.status] ?? a.status}</small></span>
              ${a.status === 'completada' ? '' : '<button type="button" class="ag-btn ag-btn-sq" data-lead-appt-cancel title="Cancelar cita" aria-label="Cancelar cita">✕</button>'}
            </div>`
          )
          .join('')
      : '<p class="muted">Este lead todavía no tiene citas.</p>');
}

document.getElementById('ag-appt-lead-list').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-lead-appt-cancel]');
  const id = btn?.closest('[data-lead-appt]')?.dataset.leadAppt;
  if (!id || !await confirmDialog('¿Cancelar esta cita?')) return;
  const { error } = await supabase.from('appointments').update({ status: 'cancelada' }).eq('id', id);
  if (error) return notify(`No se pudo cancelar la cita: ${error.message}`);
  renderLeadApptList(state.channelActiveProspectId);
  if (sectionEnabled('agenda')) loadAgenda().catch(() => {});
});

agApptForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const fd = new FormData(agApptForm);
  const when = new Date(`${fd.get('date')}T${fd.get('time')}`);
  if (Number.isNaN(when.getTime())) {
    agApptStatus.textContent = 'Indica la fecha y la hora.';
    agApptStatus.className = 'settings-status err';
    return;
  }
  const fields = {
    title: fd.get('title')?.toString().trim() || 'Cita',
    scheduled_at: when.toISOString(),
    duration_minutes: Number(fd.get('duration')) || 60,
    notes: fd.get('notes')?.toString().trim() || null,
    location: fd.get('location')?.toString().trim() || null,
  };
  agApptStatus.textContent = 'Guardando…';
  agApptStatus.className = 'settings-status';
  const { error } = agendaState.editingApptId
    ? await supabase.from('appointments').update(fields).eq('id', agendaState.editingApptId)
    : await supabase.from('appointments').insert({ ...fields, prospect_id: document.getElementById('ag-appt-prospect').value, status: 'confirmada', source: 'manual' });
  if (error) {
    agApptStatus.textContent = `Error: ${error.message}`;
    agApptStatus.className = 'settings-status err';
    return;
  }
  agApptOverlay.hidden = true;
  if (!agendaState.apptFromChat) agendaState.day = startOfDay(when);
  if (sectionEnabled('agenda')) await loadAgenda();
});
document.getElementById('ag-appt-close').addEventListener('click', () => (agApptOverlay.hidden = true));
agApptOverlay.addEventListener('click', (ev) => {
  if (ev.target === agApptOverlay) agApptOverlay.hidden = true;
});
document.getElementById('ag-new-btn').addEventListener('click', () => openApptModal());

// Botón de calendario del panel "Info del cliente": agenda una cita con el lead abierto.

// ── Botón ⚡ del chat: inscribir al lead en una cadencia de seguimiento ────────

const ciAutoOverlay = document.getElementById('ci-auto-overlay');
const ciAutoBody = document.getElementById('ci-auto-body');
const ciAutoCurrent = document.getElementById('ci-auto-current');
const ciAutoEnrollBtn = document.getElementById('ci-auto-enroll');
const ciAutoStatus = document.getElementById('ci-auto-status');
const ciAutoState = { prospectId: null, automations: [], enrollments: [], selectedId: null };

async function openAutomationModal() {
  const p = state.channelProspects.find((x) => x.id === state.channelActiveProspectId);
  if (!p) return;
  Object.assign(ciAutoState, { prospectId: p.id, selectedId: null, automations: [], enrollments: [] });
  document.getElementById('ci-auto-sub').textContent = `Inscribe a ${p.nombre || p.phone} en una cadencia de seguimiento.`;
  ciAutoBody.innerHTML = '<p class="muted">Cargando cadencias…</p>';
  ciAutoCurrent.hidden = true;
  ciAutoEnrollBtn.disabled = true;
  ciAutoStatus.textContent = '';
  ciAutoOverlay.hidden = false;
  await loadAutomationModalData();
}

async function loadAutomationModalData() {
  const prospectId = ciAutoState.prospectId;
  const [autos, enr] = await Promise.all([
    supabase.from('automations').select('id, name, status, steps').order('created_at', { ascending: false }),
    supabase.from('automation_enrollments').select('id, automation_id, enrolled_at, current_step').eq('prospect_id', prospectId).eq('status', 'activa'),
  ]);
  if (ciAutoState.prospectId !== prospectId || ciAutoOverlay.hidden) return;
  const error = autos.error || enr.error;
  if (error) {
    ciAutoBody.innerHTML = `<p class="muted">No se pudieron cargar las cadencias: ${escapeHtml(error.message)}</p>`;
    return;
  }
  ciAutoState.automations = autos.data ?? [];
  ciAutoState.enrollments = enr.data ?? [];
  renderAutomationModal();
}

// Cuándo sale el paso N de una cadencia: N días después de la inscripción, a la hora indicada (Lima, UTC-5).
function nextStepInfo(enrollment, automation) {
  const steps = Array.isArray(automation?.steps) ? automation.steps : [];
  const step = steps[enrollment.current_step ?? 0];
  if (!step) return 'Ya recibió todos los pasos';
  const lima = new Date(new Date(enrollment.enrolled_at).getTime() - 5 * 3600_000);
  const at = new Date(Date.UTC(lima.getUTCFullYear(), lima.getUTCMonth(), lima.getUTCDate() + (Number(step.day) || 1), (Number(step.hour) || 0) + 5));
  const when = at.toLocaleString('es-PE', { timeZone: 'America/Lima', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return `Próximo: ${step.title || `Paso ${(enrollment.current_step ?? 0) + 1}`} · ${when}`;
}

function renderAutomationModal() {
  const enrolledIds = new Set(ciAutoState.enrollments.map((e) => e.automation_id));
  const available = ciAutoState.automations.filter((a) => !enrolledIds.has(a.id));
  if (!ciAutoState.automations.length) {
    ciAutoBody.innerHTML = '<p class="muted" style="text-align:center;padding:18px 0;">No hay cadencias disponibles. Créalas en la sección de Automatización.</p>';
  } else if (!available.length) {
    ciAutoBody.innerHTML = '<p class="muted" style="text-align:center;padding:18px 0;">Este lead ya está inscrito en todas las cadencias disponibles.</p>';
  } else {
    ciAutoBody.innerHTML = available
      .map((a) => {
        const n = Array.isArray(a.steps) ? a.steps.length : 0;
        return `<label class="ci-auto-option"><input type="radio" name="ci-auto" value="${a.id}" ${a.id === ciAutoState.selectedId ? 'checked' : ''} />
          <span><b>${escapeHtml(a.name)}</b><small>${n} paso${n === 1 ? '' : 's'} · ${escapeHtml(a.status || 'borrador')}</small></span></label>`;
      })
      .join('');
  }
  ciAutoEnrollBtn.disabled = !ciAutoState.selectedId;

  ciAutoCurrent.hidden = !ciAutoState.enrollments.length;
  ciAutoCurrent.innerHTML = ciAutoState.enrollments.length
    ? '<div class="ag-appt-list-title">Inscrito en</div>' +
      ciAutoState.enrollments
        .map((e) => {
          const a = ciAutoState.automations.find((x) => x.id === e.automation_id);
          return `<div class="ag-appt-list-item" data-enrollment="${e.id}"><span><b>${escapeHtml(a?.name ?? 'Cadencia')}</b><small>${escapeHtml(a?.status === 'activa' ? nextStepInfo(e, a) : `Cadencia en ${a?.status ?? 'borrador'}: no envía hasta activarla`)}</small></span>
            <button type="button" class="ag-btn ag-btn-sq" data-enrollment-remove title="Sacar de la cadencia" aria-label="Sacar de la cadencia">✕</button></div>`;
        })
        .join('') +
      '<p class="muted" style="margin:4px 0 0;">Los mensajes salen solos a la hora de cada paso, desde el canal de este lead. Si el lead llega a venta o se pierde, sale de la cadencia.</p>'
    : '';
}

ciAutoBody.addEventListener('change', (ev) => {
  if (ev.target.name !== 'ci-auto') return;
  ciAutoState.selectedId = ev.target.value;
  ciAutoEnrollBtn.disabled = false;
});
ciAutoEnrollBtn.addEventListener('click', async () => {
  if (!ciAutoState.selectedId) return;
  ciAutoEnrollBtn.disabled = true;
  ciAutoStatus.textContent = 'Inscribiendo…';
  const { error } = await supabase
    .from('automation_enrollments')
    .insert({ prospect_id: ciAutoState.prospectId, automation_id: ciAutoState.selectedId });
  if (error) {
    ciAutoStatus.textContent = `Error: ${error.message}`;
    ciAutoStatus.className = 'settings-status err';
    ciAutoEnrollBtn.disabled = false;
    return;
  }
  ciAutoState.selectedId = null;
  ciAutoStatus.textContent = 'Lead inscrito ✓';
  ciAutoStatus.className = 'settings-status ok';
  await loadAutomationModalData();
});
ciAutoCurrent.addEventListener('click', async (ev) => {
  const id = ev.target.closest('[data-enrollment-remove]')?.closest('[data-enrollment]')?.dataset.enrollment;
  if (!id || !await confirmDialog('¿Sacar a este lead de la cadencia?')) return;
  const { error } = await supabase.from('automation_enrollments').delete().eq('id', id);
  if (error) return notify(`No se pudo sacar de la cadencia: ${error.message}`);
  ciAutoStatus.textContent = '';
  await loadAutomationModalData();
});
document.getElementById('ci-auto-btn').addEventListener('click', openAutomationModal);
for (const id of ['ci-auto-close', 'ci-auto-cancel']) document.getElementById(id).addEventListener('click', () => (ciAutoOverlay.hidden = true));
ciAutoOverlay.addEventListener('click', (ev) => {
  if (ev.target === ciAutoOverlay) ciAutoOverlay.hidden = true;
});

document.getElementById('ci-agenda-btn').addEventListener('click', () => {
  const p = state.channelProspects.find((x) => x.id === state.channelActiveProspectId);
  if (!p) return;
  openApptModal({ lockedLead: { id: p.id, name: p.nombre || p.phone } });
});

// ── Navegación por día y calendario ──────────────────────────────────────────

function agShiftDay(delta) {
  const d = new Date(agendaState.day);
  d.setDate(d.getDate() + delta);
  agendaState.day = d;
  renderAgenda();
}
document.getElementById('ag-prev').addEventListener('click', () => agShiftDay(-1));
document.getElementById('ag-next').addEventListener('click', () => agShiftDay(1));
document.getElementById('ag-today').addEventListener('click', () => {
  agendaState.day = startOfDay(new Date());
  renderAgenda();
});
document.getElementById('ag-refresh').addEventListener('click', () => loadAgenda());

function renderAgendaCalendar() {
  const m = agendaState.calMonth;
  document.getElementById('ag-cal-title').textContent = capitalize(m.toLocaleDateString('es-PE', { month: 'long', year: 'numeric' }));
  const first = new Date(m.getFullYear(), m.getMonth(), 1);
  const offset = (first.getDay() + 6) % 7; // semana desde lunes
  const days = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
  const cells = ['L', 'M', 'M', 'J', 'V', 'S', 'D'].map((d) => `<span class="ag-cal-dow">${d}</span>`);
  for (let i = 0; i < offset; i++) cells.push('<span></span>');
  for (let d = 1; d <= days; d++) {
    const date = new Date(m.getFullYear(), m.getMonth(), d);
    const n = agendaState.appts.filter((a) => sameDay(a.scheduled_at, date)).length;
    const cls = ['ag-cal-day', sameDay(date, new Date()) ? 'is-today' : '', sameDay(date, agendaState.day) ? 'is-selected' : ''].join(' ');
    cells.push(`<button type="button" class="${cls}" data-ag-date="${date.getTime()}">${d}${n ? `<i>${n}</i>` : ''}</button>`);
  }
  document.getElementById('ag-cal-grid').innerHTML = cells.join('');
}
document.getElementById('ag-calendar-btn').addEventListener('click', () => {
  agendaState.calMonth = new Date(agendaState.day.getFullYear(), agendaState.day.getMonth(), 1);
  renderAgendaCalendar();
  agCalOverlay.hidden = false;
});
document.getElementById('ag-cal-prev').addEventListener('click', () => {
  agendaState.calMonth = new Date(agendaState.calMonth.getFullYear(), agendaState.calMonth.getMonth() - 1, 1);
  renderAgendaCalendar();
});
document.getElementById('ag-cal-next').addEventListener('click', () => {
  agendaState.calMonth = new Date(agendaState.calMonth.getFullYear(), agendaState.calMonth.getMonth() + 1, 1);
  renderAgendaCalendar();
});
document.getElementById('ag-cal-grid').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-ag-date]');
  if (!b) return;
  agendaState.day = startOfDay(new Date(Number(b.dataset.agDate)));
  agCalOverlay.hidden = true;
  renderAgenda();
});
document.getElementById('ag-cal-close').addEventListener('click', () => (agCalOverlay.hidden = true));
agCalOverlay.addEventListener('click', (ev) => {
  if (ev.target === agCalOverlay) agCalOverlay.hidden = true;
});

// ── Métricas (embudo comercial) ──────────────────────────────────────────────
// Los conteos salen de la función SQL metrics_daily (un registro por día y asesor, calculado del CRM:
// leads, mensajes, citas y cambios de etapa). Diario, semanal y mensual son solo sumas de esos días.
// Cada etapa se mide contra la anterior y se compara con la meta de la empresa (metric_targets).

const MX_STAGES = [
  { key: 'leads', label: 'Leads' },
  { key: 'responde', label: 'Responde llamada o WhatsApp', base: 'leads', target: 'respuesta_min', short: 'Respuesta', unit: 'respuestas' },
  { key: 'agendo', label: 'Agendó visita', base: 'responde', target: 'agenda_min', short: 'Agenda', unit: 'agendas' },
  { key: 'asistio', label: 'Asistió a visita o presentación', base: 'agendo', target: 'asistencia_min', short: 'Asistencia', unit: 'asistencias' },
  { key: 'separo', label: 'Separó el inmueble', base: 'asistio', target: 'separacion_min', short: 'Separación', unit: 'separaciones' },
  { key: 'ventas', label: 'Ventas efectivas', base: 'separo', target: 'venta_min', short: 'Venta', unit: 'ventas' },
];
const MX_TARGET_FIELDS = [
  ['respuesta_min', 'Respuesta (sobre leads)'],
  ['agenda_min', 'Agenda (sobre respuestas)'],
  ['asistencia_min', 'Asistencia (sobre agendas)'],
  ['separacion_min', 'Separación (sobre asistencias)'],
  ['venta_min', 'Venta (sobre separaciones)'],
];
const MX_DEFAULT_TARGETS = {
  respuesta_min: 50, agenda_min: 15, asistencia_min: 50, separacion_min: 30, venta_min: 50,
  min_sample: 5, alert_enabled: false, alert_daily: true, alert_weekly: true, notify_agents: false,
};
const MX_STATUS_LABEL = { ok: 'En meta', warn: 'Cerca', bad: 'Bajo', na: 'Pocos datos' };

const mxState = { period: 'day', anchor: null, customFrom: '', customTo: '', allFrom: '', agent: '', origen: '', rows: [], targets: { ...MX_DEFAULT_TARGETS }, spend: {}, adjustments: [], token: 0 };

integGhlCopy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(integGhlUrl.value);
    toast('URL copiada', 'ok');
  } catch {
    integGhlUrl.select();
    toast('Copia la URL con Ctrl/Cmd + C', 'info');
  }
});

const viewMetricas = document.getElementById('view-metricas');
const mxAgentSel = document.getElementById('mx-agent');
const mxOrigenSel = document.getElementById('mx-origen');

const mxMoney = (n) => `S/. ${n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const mxPct = (n) => (n == null ? '—' : `${n.toLocaleString('es-PE', { maximumFractionDigits: 1 })}%`);
const mxDate = (d, opts) => new Date(`${d}T12:00:00Z`).toLocaleDateString('es-PE', { timeZone: 'UTC', ...opts });
const mxDaysInMonth = (d) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).getUTCDate();

function mxRange() {
  const a = mxState.anchor;
  if (mxState.period === 'week') {
    const dow = new Date(`${a}T12:00:00Z`).getUTCDay();
    const from = addDays(a, -((dow + 6) % 7));
    return { from, to: addDays(from, 6) };
  }
  if (mxState.period === 'month') {
    const from = `${a.slice(0, 7)}-01`;
    return { from, to: `${a.slice(0, 7)}-${String(mxDaysInMonth(a)).padStart(2, '0')}` };
  }
  if (mxState.period === 'quarter') {
    const y = a.slice(0, 4);
    const q = Math.floor((Number(a.slice(5, 7)) - 1) / 3);
    const lastMonth = String(q * 3 + 3).padStart(2, '0');
    return { from: `${y}-${String(q * 3 + 1).padStart(2, '0')}-01`, to: `${y}-${lastMonth}-${String(mxDaysInMonth(`${y}-${lastMonth}-01`)).padStart(2, '0')}` };
  }
  if (mxState.period === 'year') return { from: `${a.slice(0, 4)}-01-01`, to: `${a.slice(0, 4)}-12-31` };
  if (mxState.period === 'all') return { from: mxState.allFrom || limaToday(), to: limaToday() };
  if (mxState.period === 'custom') {
    const from = mxState.customFrom || addDays(limaToday(), -29);
    const to = mxState.customTo || limaToday();
    return from <= to ? { from, to } : { from: to, to: from };
  }
  return { from: a, to: a };
}

// Rango que muestra la grilla por día: en la vista diaria, los 7 días que terminan en la fecha elegida.
function mxGridRange() {
  const r = mxRange();
  return mxState.period === 'day' ? { from: addDays(r.to, -6), to: r.to } : r;
}

function mxRangeLabel() {
  const r = mxRange();
  if (mxState.period === 'day') return mxDate(r.from, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  if (mxState.period === 'week') return `Semana del ${mxDate(r.from, { day: 'numeric', month: 'short' })} al ${mxDate(r.to, { day: 'numeric', month: 'short', year: 'numeric' })}`;
  if (mxState.period === 'quarter') return `Trimestre ${Math.floor((Number(r.from.slice(5, 7)) - 1) / 3) + 1} de ${r.from.slice(0, 4)} · ${mxDate(r.from, { month: 'short' })} – ${mxDate(r.to, { month: 'short' })}`;
  if (mxState.period === 'year') return `Año ${r.from.slice(0, 4)}`;
  if (mxState.period === 'all') return `Todo el historial · desde ${mxDate(r.from, { day: 'numeric', month: 'short', year: 'numeric' })}`;
  if (mxState.period === 'custom') return `Del ${mxDate(r.from, { day: 'numeric', month: 'short', year: 'numeric' })} al ${mxDate(r.to, { day: 'numeric', month: 'short', year: 'numeric' })}`;
  return mxDate(r.from, { month: 'long', year: 'numeric' });
}

const mxEmptyTotals = () => ({ leads: 0, responde: 0, agendo: 0, asistio: 0, separo: 0, ventas: 0 });

const mxAgentOk = (row, agent) => !agent || (agent === 'none' ? row.agent_id == null : row.agent_id === agent);
const mxOrigenOk = (row, origen) => !origen || (origen === 'none' ? row.origen == null : row.origen === origen);
const mxMatchesAgent = (row) => mxAgentOk(row, mxState.agent) && mxOrigenOk(row, mxState.origen);

function mxSum(rows, from, to, filter = () => true) {
  const t = mxEmptyTotals();
  for (const r of rows) {
    if (r.day < from || r.day > to || !filter(r)) continue;
    for (const k of Object.keys(t)) t[k] += r[k] ?? 0;
  }
  return t;
}

// Evalúa una etapa contra su meta. need = cuántos resultados faltan para llegar a la meta.
function mxEvaluate(stage, totals) {
  const base = totals[stage.base];
  const pct = base ? (totals[stage.key] / base) * 100 : null;
  const target = Number(mxState.targets[stage.target]);
  if (!base || base < mxState.targets.min_sample) return { pct, target, status: 'na', need: 0 };
  const need = Math.max(0, Math.ceil((target / 100) * base) - totals[stage.key]);
  const status = pct >= target ? 'ok' : pct >= target * 0.8 ? 'warn' : 'bad';
  return { pct, target, status, need };
}

// Inversión del periodo: la del mes repartida por días.
function mxSpendFor(from, to) {
  let total = 0;
  let any = false;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const amt = mxState.spend[`${d.slice(0, 7)}-01`];
    if (amt != null) {
      any = true;
      total += amt / mxDaysInMonth(d);
    }
  }
  return any ? total : null;
}

async function loadMetricas() {
  if (!mxState.anchor) mxState.anchor = limaToday();
  const orgId = state.me.organization?.id;
  const token = ++mxState.token;
  const range = mxRange();
  const grid = mxGridRange();
  const manage = can('metrics.manage');

  mxAgentSel.hidden = !state.me.isAdmin;
  if (!state.agents.length) await loadAgents();
  renderMxAgentSelect();
  mxOrigenSel.innerHTML =
    '<option value="">Todos los orígenes</option>' +
    ORIGEN_OPTIONS.filter((o) => o.value).map((o) => `<option value="${o.value}">${o.icon} ${escapeHtml(o.label)}</option>`).join('') +
    '<option value="none">Sin clasificar</option>';
  mxOrigenSel.value = mxState.origen;

  const queryFrom = mxState.period === 'all' ? '2020-01-01' : grid.from;
  // La API devuelve como máximo 1000 filas por consulta: en rangos largos se pagina.
  const fetchMetricRows = async () => {
    const rows = [];
    for (let page = 0; page < 50; page++) {
      const { data, error } = await supabase
        .rpc('metrics_daily', { p_org: orgId, p_from: queryFrom, p_to: range.to })
        .order('day').order('agent_id', { nullsFirst: true }).order('origen', { nullsFirst: true })
        .range(page * 1000, page * 1000 + 999);
      if (error) return { data: null, error };
      rows.push(...data);
      if (data.length < 1000) break;
    }
    return { data: rows, error: null };
  };
  const [rowsRes, targetsRes, spendRes, adjRes] = await Promise.all([
    fetchMetricRows(),
    supabase.from('metric_targets').select('*').maybeSingle(),
    supabase.from('metric_spend').select('month, amount').gte('month', `${queryFrom.slice(0, 7)}-01`).lte('month', range.to),
    manage
      ? supabase.from('metric_adjustments').select('*').order('day', { ascending: false }).order('created_at', { ascending: false }).limit(15)
      : Promise.resolve({ data: [] }),
  ]);
  if (token !== mxState.token) return; // llegó una consulta más nueva
  if (rowsRes.error) {
    console.error('Error cargando métricas:', rowsRes.error.message);
    document.getElementById('mx-funnel').innerHTML = '<p class="ag-empty">Error cargando las métricas.</p>';
    return;
  }
  mxState.rows = rowsRes.data ?? [];
  // "Todo": desde el primer día con datos.
  mxState.allFrom = mxState.rows.reduce((min, r) => (r.day < min ? r.day : min), limaToday());
  mxState.targets = { ...MX_DEFAULT_TARGETS, ...(targetsRes.data ?? {}) };
  mxState.spend = Object.fromEntries((spendRes.data ?? []).map((s) => [s.month, Number(s.amount)]));
  mxState.adjustments = adjRes.data ?? [];
  renderMetricas();
}

function renderMxAgentSelect() {
  if (!state.me.isAdmin) return;
  const cur = mxState.agent;
  mxAgentSel.innerHTML =
    '<option value="">Todo el equipo</option>' +
    state.agents.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('') +
    '<option value="none">Sin asignar</option>';
  mxAgentSel.value = cur;
}

function renderMetricas() {
  const range = mxRange();
  document.getElementById('mx-range-label').textContent = mxRangeLabel();
  document.querySelectorAll('#mx-period .chip').forEach((c) => c.classList.toggle('is-active', c.dataset.mxPeriod === mxState.period));
  document.getElementById('mx-custom').hidden = mxState.period !== 'custom';
  document.getElementById('mx-daynav').hidden = mxState.period === 'all' || mxState.period === 'custom';
  if (mxState.period === 'custom') {
    document.getElementById('mx-from').value = range.from;
    document.getElementById('mx-to').value = range.to;
  }

  const totals = mxSum(mxState.rows, range.from, range.to, mxMatchesAgent);
  const teamScope = !mxState.agent && !mxState.origen && state.me.isAdmin;
  const spend = teamScope ? mxSpendFor(range.from, range.to) : null;

  renderMxKpis(totals);
  renderMxFunnel(totals, spend, teamScope);
  renderMxOrigins(range);
  renderMxAgents(range, totals);
  renderMxDays();
  renderMxTargets();
  renderMxAdjust();
  loadMxAi(range);
}

function renderMxKpis(t) {
  const resp = mxEvaluate(MX_STAGES[1], t);
  const conv = t.leads ? (t.ventas / t.leads) * 100 : null;
  const cell = (top, sub, cls = '') => `<div class="ag-kpi"><div><div class="ag-kpi-top ${cls}">${top}</div><div class="ag-kpi-sub">${sub}</div></div></div>`;
  document.getElementById('mx-kpis').innerHTML =
    cell(`<b>${t.leads}</b>`, 'Leads nuevos') +
    cell(`<b>${mxPct(resp.pct)}</b>`, `Respuesta · meta ${mxPct(resp.target)}`, `mx-text-${resp.status}`) +
    cell(`<b>${t.agendo}</b>`, `Visitas agendadas · ${t.asistio} asistieron`) +
    cell(`<b>${t.ventas}</b>`, `Ventas · conversión ${mxPct(conv)}`);
}

function renderMxFunnel(t, spend, teamScope) {
  const rows = MX_STAGES.map((s, i) => {
    const ev = s.base ? mxEvaluate(s, t) : null;
    const pctCell = s.base
      ? `<td class="mx-pct mx-${ev.status}" title="${MX_STATUS_LABEL[ev.status]} · meta ${mxPct(ev.target)}">${mxPct(ev.pct)}</td>`
      : '<td class="mx-pct">100%</td>';
    const cost = spend != null && t[s.key] ? mxMoney(spend / t[s.key]) : '—';
    const spendCell = i === 0 ? `<td class="mx-spend" rowspan="${MX_STAGES.length}">${spend != null ? mxMoney(spend) : teamScope ? '<span class="muted">Sin inversión cargada</span>' : '<span class="muted">Solo vista de todo el equipo y todos los orígenes</span>'}</td>` : '';
    return `<tr class="${i === 0 || i === MX_STAGES.length - 1 ? 'mx-strong' : ''}"><td>${s.label}</td>${pctCell}<td class="mx-num">${t[s.key]}</td><td class="mx-cost">${cost}</td>${spendCell}</tr>`;
  }).join('');
  const conv = t.leads ? (t.ventas / t.leads) * 100 : null;
  document.getElementById('mx-funnel').innerHTML = `
    <div class="mx-table-wrap"><table class="mx-table">
      <thead><tr><th>KPI</th><th>%</th><th>Resultados</th><th>Costo unidad</th><th>Inversión</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr><td>Tasa de conversión / Leads</td><td colspan="4">${mxPct(conv)}</td></tr></tfoot>
    </table></div>`;
}

// Equipo: una fila por asesor. Con un asesor elegido: qué le falta para llegar a cada meta.
function renderMxAgents(range, totals) {
  const el = document.getElementById('mx-agents');
  const checked = MX_STAGES.slice(1);

  if (mxState.agent || !state.me.isAdmin) {
    const items = checked
      .map((s) => ({ s, ev: mxEvaluate(s, totals) }))
      .filter((x) => x.ev.status === 'bad' || x.ev.status === 'warn')
      .map(({ s, ev }) => `<li class="mx-${ev.status}"><b>${s.short}</b>: ${mxPct(ev.pct)} (meta ${mxPct(ev.target)}) — faltan <b>${ev.need}</b> ${s.unit}</li>`);
    el.innerHTML = `
      <div class="mx-card-title">Qué le falta</div>
      ${items.length ? `<ul class="mx-need">${items.join('')}</ul>` : '<p class="ag-empty">Está en meta en todas las etapas con datos suficientes.</p>'}`;
    return;
  }

  const ids = new Set(mxState.rows.filter((r) => r.day >= range.from && r.day <= range.to).map((r) => r.agent_id ?? 'none'));
  const list = state.agents.map((a) => ({ id: a.id, name: a.name }));
  if (ids.has('none')) list.push({ id: 'none', name: 'Sin asignar' });

  const body = list
    .map((a) => {
      const t = mxSum(mxState.rows, range.from, range.to, (r) => mxAgentOk(r, a.id) && mxOrigenOk(r, mxState.origen));
      const evs = checked.map((s) => ({ s, ev: mxEvaluate(s, t) }));
      const low = evs.filter((x) => x.ev.status === 'bad');
      const state_ = low.length ? 'bad' : evs.some((x) => x.ev.status === 'warn') ? 'warn' : evs.every((x) => x.ev.status === 'na') ? 'na' : 'ok';
      const label = low.length ? `Bajo en ${low.map((x) => x.s.short.toLowerCase()).join(', ')}` : MX_STATUS_LABEL[state_];
      return `<tr data-mx-agent="${a.id}" class="mx-row-click">
        <td><b>${escapeHtml(a.name)}</b></td><td class="mx-num">${t.leads}</td>
        ${evs.map(({ ev }) => `<td class="mx-pct mx-${ev.status}" title="${ev.status === 'na' ? 'Pocos datos' : `Meta ${mxPct(ev.target)} · faltan ${ev.need}`}">${mxPct(ev.pct)}</td>`).join('')}
        <td><span class="mx-badge mx-${state_}">${escapeHtml(label)}</span></td></tr>`;
    })
    .join('');
  el.innerHTML = `
    <div class="mx-card-title">Cómo va cada asesor</div>
    <div class="mx-table-wrap"><table class="mx-table mx-table-sm">
      <thead><tr><th>Asesor</th><th>Leads</th>${checked.map((s) => `<th>${s.short}</th>`).join('')}<th>Estado</th></tr></thead>
      <tbody>${body || '<tr><td colspan="8" class="ag-empty">Sin asesores.</td></tr>'}</tbody>
    </table></div>
    <p class="mx-hint">Toca un asesor para ver qué le falta.</p>`;
}

// Embudo por origen (respeta el filtro de asesor): de dónde vienen los leads que sí avanzan.
function renderMxOrigins(range) {
  const el = document.getElementById('mx-origins');
  if (mxState.origen) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const checked = MX_STAGES.slice(1);
  const list = [...ORIGEN_OPTIONS.filter((o) => o.value), { value: 'none', label: 'Sin clasificar', icon: '📍' }];
  const body = list
    .map((o) => {
      const t = mxSum(mxState.rows, range.from, range.to, (r) => mxAgentOk(r, mxState.agent) && mxOrigenOk(r, o.value));
      if (!MX_STAGES.some((s) => t[s.key])) return '';
      const conv = t.leads ? (t.ventas / t.leads) * 100 : null;
      return `<tr data-mx-origen="${o.value}" class="mx-row-click"><td><b>${o.icon} ${escapeHtml(o.label)}</b></td><td class="mx-num">${t.leads}</td>
        ${checked.map((s) => { const ev = mxEvaluate(s, t); return `<td class="mx-pct mx-${ev.status}" title="${t[s.key]} · meta ${mxPct(ev.target)}">${mxPct(ev.pct)}</td>`; }).join('')}
        <td class="mx-num">${t.ventas}</td><td>${mxPct(conv)}</td></tr>`;
    })
    .join('');
  el.innerHTML = `
    <div class="mx-card-title">Por origen del lead</div>
    <div class="mx-table-wrap"><table class="mx-table mx-table-sm">
      <thead><tr><th>Origen</th><th>Leads</th>${checked.map((s) => `<th>${s.short}</th>`).join('')}<th>Ventas</th><th>Conv.</th></tr></thead>
      <tbody>${body || '<tr><td colspan="9" class="ag-empty">Sin datos en este periodo.</td></tr>'}</tbody>
    </table></div>
    <p class="mx-hint">Márcalo en el chat (chip "Origen"). Los anuncios de Facebook se marcan solos. Toca un origen para filtrar.</p>`;
}

function renderMxDays() {
  const g = mxGridRange();
  const range = mxRange();
  const long = mxState.period !== 'day' && (Date.parse(g.to) - Date.parse(g.from)) / 86400000 > 62;
  const rowHtml = (label, t, cur) => {
    const ev = mxEvaluate(MX_STAGES[1], t);
    return `<tr class="${cur}"><td>${label}</td>${MX_STAGES.map((s) => `<td class="mx-num">${t[s.key]}</td>`).join('')}<td class="mx-pct mx-${ev.status}">${mxPct(ev.pct)}</td></tr>`;
  };
  let body = '';
  if (long) {
    // Rangos largos: una fila por mes.
    let m = `${g.from.slice(0, 7)}-01`;
    while (m <= g.to) {
      const end = `${m.slice(0, 7)}-${String(mxDaysInMonth(m)).padStart(2, '0')}`;
      body += rowHtml(mxDate(m, { month: 'long', year: 'numeric' }), mxSum(mxState.rows, m < g.from ? g.from : m, end > g.to ? g.to : end, mxMatchesAgent), '');
      m = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 1, 12)).toISOString().slice(0, 10);
    }
  } else {
    for (let d = g.from; d <= g.to; d = addDays(d, 1)) {
      body += rowHtml(mxDate(d, { weekday: 'short', day: 'numeric', month: 'short' }), mxSum(mxState.rows, d, d, mxMatchesAgent), d >= range.from && d <= range.to ? ' mx-day-current' : '');
    }
  }
  document.getElementById('mx-days').innerHTML = `
    <div class="mx-card-title">${long ? 'Registro mensual' : 'Registro diario'}</div>
    <div class="mx-table-wrap"><table class="mx-table mx-table-sm">
      <thead><tr><th>${long ? 'Mes' : 'Día'}</th><th>Leads</th><th>Resp.</th><th>Agendó</th><th>Asistió</th><th>Separó</th><th>Ventas</th><th>% resp.</th></tr></thead>
      <tbody>${body}</tbody>
    </table></div>`;
}

function renderMxTargets() {
  const manage = can('metrics.manage');
  const tg = mxState.targets;
  const month = `${mxState.anchor.slice(0, 7)}-01`;
  const dis = manage ? '' : 'disabled';
  document.getElementById('mx-targets').innerHTML = `
    <div class="mx-card-title">Metas de referencia</div>
    <div class="mx-form">
      ${MX_TARGET_FIELDS.map(([k, l]) => `<label class="mx-field"><span>${l}</span><span class="mx-input-suffix"><input type="number" min="0" max="100" step="1" data-mx-target="${k}" value="${tg[k]}" ${dis} />%</span></label>`).join('')}
      <label class="mx-field"><span>Mínimo de datos para evaluar</span><input type="number" min="1" step="1" data-mx-target="min_sample" value="${tg.min_sample}" ${dis} /></label>
      <div class="mx-checks">
        <label><input type="checkbox" data-mx-target="alert_enabled" ${tg.alert_enabled ? 'checked' : ''} ${dis} /> Avisar por WhatsApp a los números de alerta</label>
        <label><input type="checkbox" data-mx-target="alert_daily" ${tg.alert_daily ? 'checked' : ''} ${dis} /> Resumen diario (8:00 a. m.)</label>
        <label><input type="checkbox" data-mx-target="alert_weekly" ${tg.alert_weekly ? 'checked' : ''} ${dis} /> Resumen semanal (lunes)</label>
        <label><input type="checkbox" data-mx-target="notify_agents" ${tg.notify_agents ? 'checked' : ''} ${dis} /> Avisar también a cada asesor bajo la meta</label>
      </div>
      ${manage ? '<button type="button" class="btn btn-primary" id="mx-save-targets">Guardar metas</button><span class="mx-status" id="mx-targets-status"></span>' : ''}
    </div>
    ${manage ? `
    <div class="mx-form mx-form-sep">
      <label class="mx-field"><span>Inversión de ${mxDate(month, { month: 'long', year: 'numeric' })}</span>
        <span class="mx-input-suffix">S/. <input type="number" min="0" step="0.01" id="mx-spend-input" value="${mxState.spend[month] ?? ''}" placeholder="0.00" /></span></label>
      <button type="button" class="btn" id="mx-save-spend">Guardar inversión</button><span class="mx-status" id="mx-spend-status"></span>
    </div>` : ''}
    <ul class="mx-tips">
      <li>Llama en los primeros 5 minutos y haz hasta 6 intentos de contacto en la semana antes de descartar.</li>
      <li>Anota las objeciones más comunes para mejorar el marketing con ese feedback.</li>
      <li>Para sumar visitas o separaciones que el CRM no detectó, usa un ajuste manual.</li>
    </ul>`;
}

function renderMxAdjust() {
  const el = document.getElementById('mx-adjust');
  if (!can('metrics.manage')) {
    el.innerHTML = '';
    return;
  }
  const agentName = (id) => (id ? state.agents.find((a) => a.id === id)?.name ?? '—' : 'Sin asignar');
  const stageLabel = (k) => MX_STAGES.find((s) => s.key === k)?.label ?? k;
  el.innerHTML = `
    <div class="mx-card-title">Ajuste manual</div>
    <div class="mx-form">
      <label class="mx-field"><span>Asesor</span><select id="mx-adj-agent"><option value="">Sin asignar</option>${state.agents.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('')}</select></label>
      <label class="mx-field"><span>Día</span><input type="date" id="mx-adj-day" value="${limaToday()}" max="${limaToday()}" /></label>
      <label class="mx-field"><span>Etapa</span><select id="mx-adj-stage">${MX_STAGES.map((s) => `<option value="${s.key}">${s.label}</option>`).join('')}</select></label>
      <label class="mx-field"><span>Cantidad (negativa para restar)</span><input type="number" step="1" id="mx-adj-qty" value="1" /></label>
      <label class="mx-field"><span>Nota</span><input type="text" id="mx-adj-note" maxlength="140" placeholder="Opcional" /></label>
      <button type="button" class="btn" id="mx-adj-add">Agregar ajuste</button><span class="mx-status" id="mx-adj-status"></span>
    </div>
    ${mxState.adjustments.length ? `<ul class="mx-adj-list">${mxState.adjustments
      .map((a) => `<li><span>${mxDate(a.day, { day: 'numeric', month: 'short' })} · ${escapeHtml(agentName(a.agent_id))} · ${escapeHtml(stageLabel(a.stage))} <b>${a.qty > 0 ? '+' : ''}${a.qty}</b>${a.note ? ` · ${escapeHtml(a.note)}` : ''}</span><button type="button" class="mx-adj-del" data-mx-del="${a.id}" aria-label="Quitar ajuste">✕</button></li>`)
      .join('')}</ul>` : ''}`;
}

const mxSetStatus = (id, text) => {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
};

async function mxSaveTargets() {
  const patch = {};
  document.querySelectorAll('[data-mx-target]').forEach((el) => {
    const k = el.dataset.mxTarget;
    patch[k] = el.type === 'checkbox' ? el.checked : Number(el.value);
  });
  for (const [k] of MX_TARGET_FIELDS) {
    if (!(patch[k] >= 0 && patch[k] <= 100)) return mxSetStatus('mx-targets-status', 'Cada meta debe estar entre 0 y 100.');
  }
  if (!(patch.min_sample >= 1)) return mxSetStatus('mx-targets-status', 'El mínimo de datos debe ser 1 o más.');
  mxSetStatus('mx-targets-status', 'Guardando…');
  const orgId = state.me.organization?.id;
  let { data, error } = await supabase.from('metric_targets').update(patch).eq('organization_id', orgId).select();
  if (!error && !data.length) ({ error } = await supabase.from('metric_targets').insert({ organization_id: orgId, ...patch }));
  if (error) return mxSetStatus('mx-targets-status', `Error: ${error.message}`);
  mxState.targets = { ...mxState.targets, ...patch };
  renderMetricas();
  mxSetStatus('mx-targets-status', 'Guardado ✓');
}

async function mxSaveSpend() {
  const raw = document.getElementById('mx-spend-input').value;
  const amount = Number(raw);
  const month = `${mxState.anchor.slice(0, 7)}-01`;
  if (raw === '' || !(amount >= 0)) return mxSetStatus('mx-spend-status', 'Escribe un monto válido.');
  mxSetStatus('mx-spend-status', 'Guardando…');
  const { error } = await supabase
    .from('metric_spend')
    .upsert({ organization_id: state.me.organization?.id, month, amount }, { onConflict: 'organization_id,month' });
  if (error) return mxSetStatus('mx-spend-status', `Error: ${error.message}`);
  mxState.spend[month] = amount;
  renderMetricas();
  mxSetStatus('mx-spend-status', 'Guardado ✓');
}

async function mxAddAdjustment() {
  const qty = parseInt(document.getElementById('mx-adj-qty').value, 10);
  const day = document.getElementById('mx-adj-day').value;
  if (!day || !qty) return mxSetStatus('mx-adj-status', 'Indica el día y una cantidad distinta de 0.');
  mxSetStatus('mx-adj-status', 'Guardando…');
  const { error } = await supabase.from('metric_adjustments').insert({
    agent_id: document.getElementById('mx-adj-agent').value || null,
    day,
    stage: document.getElementById('mx-adj-stage').value,
    qty,
    note: document.getElementById('mx-adj-note').value.trim() || null,
  });
  if (error) return mxSetStatus('mx-adj-status', `Error: ${error.message}`);
  await loadMetricas();
}

function mxShift(dir) {
  if (mxState.period === 'day') mxState.anchor = addDays(mxState.anchor, dir);
  else if (mxState.period === 'week') mxState.anchor = addDays(mxState.anchor, 7 * dir);
  else {
    const [y, m] = mxState.anchor.split('-').map(Number);
    const step = mxState.period === 'quarter' ? 3 : mxState.period === 'year' ? 12 : 1;
    mxState.anchor = new Date(Date.UTC(y, m - 1 + dir * step, 1, 12)).toISOString().slice(0, 10);
  }
  loadMetricas();
}

document.getElementById('mx-period').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-mx-period]');
  if (!b) return;
  mxState.period = b.dataset.mxPeriod;
  loadMetricas();
});
for (const id of ['mx-from', 'mx-to']) {
  document.getElementById(id).addEventListener('change', (ev) => {
    if (!ev.target.value) return;
    if (id === 'mx-from') mxState.customFrom = ev.target.value;
    else mxState.customTo = ev.target.value;
    // Si solo se tocó una punta, la otra toma el valor mostrado.
    mxState.customFrom = mxState.customFrom || document.getElementById('mx-from').value;
    mxState.customTo = mxState.customTo || document.getElementById('mx-to').value;
    loadMetricas();
  });
}
document.getElementById('mx-prev').addEventListener('click', () => mxShift(-1));
document.getElementById('mx-next').addEventListener('click', () => mxShift(1));
document.getElementById('mx-today').addEventListener('click', () => {
  mxState.anchor = limaToday();
  loadMetricas();
});
document.getElementById('mx-refresh').addEventListener('click', () => loadMetricas());
mxOrigenSel.addEventListener('change', () => {
  mxState.origen = mxOrigenSel.value;
  renderMetricas();
});
mxAgentSel.addEventListener('change', () => {
  mxState.agent = mxAgentSel.value;
  renderMetricas();
});
viewMetricas.addEventListener('click', async (ev) => {
  const orow = ev.target.closest('[data-mx-origen]');
  if (orow) {
    mxState.origen = orow.dataset.mxOrigen;
    mxOrigenSel.value = mxState.origen;
    return renderMetricas();
  }
  const row = ev.target.closest('[data-mx-agent]');
  if (row) {
    mxState.agent = row.dataset.mxAgent;
    mxAgentSel.value = mxState.agent;
    return renderMetricas();
  }
  if (ev.target.closest('#mx-save-targets')) return mxSaveTargets();
  if (ev.target.closest('#mx-save-spend')) return mxSaveSpend();
  if (ev.target.closest('#mx-adj-add')) return mxAddAdjustment();
  const del = ev.target.closest('[data-mx-del]');
  if (del) {
    const { error } = await supabase.from('metric_adjustments').delete().eq('id', del.dataset.mxDel);
    if (error) notify(`No se pudo quitar el ajuste: ${error.message}`);
    else await loadMetricas();
  }
});

(async function init() {
  fillDialSelects();
  const { data } = await supabase.auth.getSession();
  if (data.session) await bootstrapSession(data.session);
  else showScreen('login');
})();


// ── Centro IA ────────────────────────────────────────────────────────────────
// Pestañas: Laboratorio (ai-lab). Las demás se agregan en sus propias secciones de código.

const ciaState = { tab: 'lab', history: [], memoria: {}, lead: {}, busy: false };
const ciaTabLoaders = {};

function setCiaTab(tab) {
  ciaState.tab = tab;
  document.querySelectorAll('[data-cia-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.ciaTab === tab));
  document.querySelectorAll('[data-cia-panel]').forEach((p) => (p.hidden = p.dataset.ciaPanel !== tab));
  ciaTabLoaders[tab]?.();
}
document.querySelector('.cia-tabs')?.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-cia-tab]');
  if (b) setCiaTab(b.dataset.ciaTab);
});

function openCentroIa() {
  setCiaTab(ciaState.tab);
}

// ── Laboratorio ──
const ciaLabVendor = document.getElementById('cia-lab-vendor');
const ciaLabThread = document.getElementById('cia-lab-thread');
const ciaLabInput = document.getElementById('cia-lab-input');
const ciaLabFlags = document.getElementById('cia-lab-flags');

ciaTabLoaders.lab = () => {
  const withAi = state.vendors.filter((v) => v.ai_key_set);
  const cur = ciaLabVendor.value;
  ciaLabVendor.innerHTML = withAi.length
    ? withAi.map((v) => `<option value="${v.id}">${escapeHtml(v.name)}${v.agente_v2 ? ' · IA mejorada' : ''}</option>`).join('')
    : '<option value="">Ningún canal tiene IA configurada</option>';
  if (cur && withAi.some((v) => v.id === cur)) ciaLabVendor.value = cur;
};

function ciaLabReset() {
  ciaState.history = [];
  ciaState.memoria = {};
  ciaState.lead = {};
  ciaState.campos = {};
  ciaLabThread.innerHTML = '<p class="muted cia-lab-empty">Escribe como si fueras un cliente. Nada se envía por WhatsApp ni se guarda en tus leads.</p>';
  ciaLabFlags.innerHTML = '<span class="muted">Sin turnos todavía.</span>';
  document.getElementById('cia-lab-memoria').textContent = '{}';
  document.getElementById('cia-lab-datos').textContent = '{}';
  document.getElementById('cia-lab-context').textContent = '';
}
document.getElementById('cia-lab-reset')?.addEventListener('click', ciaLabReset);
ciaLabVendor?.addEventListener('change', ciaLabReset);

function ciaLabBubble(role, text, extra = '') {
  ciaLabThread.querySelector('.cia-lab-empty')?.remove();
  ciaLabThread.insertAdjacentHTML(
    'beforeend',
    `<div class="cia-msg cia-msg-${role}${extra}"><div class="cia-msg-body">${escapeHtml(text).replace(/\n/g, '<br>')}</div></div>`
  );
  ciaLabThread.scrollTop = ciaLabThread.scrollHeight;
}

document.getElementById('cia-lab-form')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const text = ciaLabInput.value.trim();
  if (!text || ciaState.busy || !ciaLabVendor.value) return;
  ciaState.busy = true;
  ciaLabInput.value = '';
  ciaLabBubble('user', text);
  ciaLabBubble('ai', 'Escribiendo…', ' is-typing');
  try {
    const res = await fetch(`${FUNCTIONS_URL}/ai-lab`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({
        vendor_id: ciaLabVendor.value,
        history: ciaState.history,
        message: text,
        memoria: ciaState.memoria,
        prospect: ciaState.lead,
        campos: ciaState.campos ?? {},
        prompt_override: document.getElementById('cia-lab-prompt').value.trim() || undefined,
      }),
    });
    const d = await res.json().catch(() => ({}));
    ciaLabThread.querySelector('.is-typing')?.remove();
    if (!res.ok) throw new Error(d.error || `Error ${res.status}`);
    ciaLabBubble('ai', d.blocked ? `(No se envió: la IA iba a repetirse) ${d.reply}` : d.reply, d.blocked ? ' is-blocked' : '');
    ciaState.history.push({ role: 'user', content: text });
    if (!d.blocked) ciaState.history.push({ role: 'assistant', content: d.reply });
    ciaState.memoria = d.memoria ?? {};
    // Igual que en el bot real: los datos nuevos se suman a la ficha y un vacío no borra.
    for (const [k, v] of Object.entries(d.extracted ?? {})) if (v !== null && v !== '' && v !== undefined) ciaState.lead[k] = v;
    ciaState.campos = d.campos ?? {};
    const flag = (ok, label) => `<span class="cia-flag ${ok ? 'is-ok' : 'is-bad'}">${label}</span>`;
    ciaLabFlags.innerHTML = [
      flag(!d.loop_detected, d.loop_detected ? `🔁 Bucle detectado (${d.attempts} intentos)` : 'Sin bucle'),
      d.blocked ? flag(false, '⛔ Bloqueado: iría a una persona') : '',
      d.handoff ? flag(false, `🙋 Deriva: ${escapeHtml(d.handoff.motivo)}`) : '',
      `<span class="cia-flag">Modo: ${escapeHtml(d.memoria?.modo ?? 'normal')}</span>`,
      `<span class="cia-flag">${d.usage?.in ?? 0} → ${d.usage?.out ?? 0} tokens</span>`,
      `<span class="cia-flag">${((d.latency_ms ?? 0) / 1000).toFixed(1)} s</span>`,
    ].join('');
    document.getElementById('cia-lab-memoria').textContent = JSON.stringify(ciaState.memoria, null, 2);
    document.getElementById('cia-lab-datos').textContent = JSON.stringify({ ...ciaState.lead, ...(ciaState.campos ?? {}) }, null, 2);
    document.getElementById('cia-lab-context').textContent = d.context ?? '';
  } catch (e) {
    ciaLabThread.querySelector('.is-typing')?.remove();
    ciaLabBubble('ai', `Error: ${e.message}`, ' is-blocked');
  } finally {
    ciaState.busy = false;
    ciaLabInput.focus();
  }
});


// ── Auditoría (ai_runs; solo administradores por RLS) ──
// Tarifa pública aproximada en US$ por millón de tokens [entrada, salida]. Sin tarifa = no se estima.
const AI_PRICES = [
  [/gpt-4o-mini/i, 0.15, 0.6], [/gpt-4o/i, 2.5, 10], [/gpt-4\.1-nano/i, 0.1, 0.4], [/gpt-4\.1-mini/i, 0.4, 1.6], [/gpt-4\.1/i, 2, 8],
  [/haiku/i, 0.8, 4], [/sonnet/i, 3, 15], [/opus/i, 15, 75], [/gemini.*flash/i, 0.1, 0.4], [/gemini.*pro/i, 1.25, 5],
];
function aiRunCost(r) {
  const price = AI_PRICES.find(([re]) => re.test(r.model ?? ''));
  if (!price) return null;
  return ((r.tokens_in ?? 0) * price[1] + (r.tokens_out ?? 0) * price[2]) / 1e6;
}
const fmtUsd = (n) => (n === null ? '—' : n < 0.01 && n > 0 ? '< US$0.01' : `US$${n.toFixed(2)}`);

async function loadCiaAudit() {
  const kpisEl = document.getElementById('cia-audit-kpis');
  const vendorSel = document.getElementById('cia-audit-vendor');
  if (!vendorSel.options.length) {
    vendorSel.innerHTML = '<option value="">Todos los canales</option>' + state.vendors.map((v) => `<option value="${v.id}">${escapeHtml(v.name)}</option>`).join('');
  }
  if (!state.me.isAdmin) {
    kpisEl.innerHTML = '<p class="muted">Solo el administrador de la empresa puede ver la auditoría.</p>';
    return;
  }
  kpisEl.innerHTML = '<p class="muted">Cargando…</p>';
  const days = Number(document.getElementById('cia-audit-period').value) || 7;
  const filter = document.getElementById('cia-audit-filter').value;
  let q = supabase
    .from('ai_runs')
    .select('*')
    .gte('created_at', new Date(Date.now() - days * 86400000).toISOString())
    .order('created_at', { ascending: false })
    .limit(3000);
  if (vendorSel.value) q = q.eq('vendor_id', vendorSel.value);
  if (filter === 'error') q = q.not('error', 'is', null);
  if (filter === 'loop') q = q.eq('loop_detected', true);
  if (filter === 'blocked') q = q.eq('blocked', true);
  if (filter === 'lab') q = q.eq('source', 'lab');
  const { data, error } = await q;
  if (error) {
    kpisEl.innerHTML = `<p class="muted">No se pudo cargar: ${escapeHtml(error.message)}</p>`;
    return;
  }
  const runs = data ?? [];
  const ok = runs.filter((r) => !r.error);
  const sum = (arr, f) => arr.reduce((a, r) => a + (f(r) ?? 0), 0);
  const cost = sum(runs, aiRunCost);
  const leads = new Set(runs.filter((r) => r.prospect_id).map((r) => r.prospect_id));
  const avgLat = ok.length ? sum(ok, (r) => r.latency_ms) / ok.length / 1000 : 0;
  const kpi = (v, l, cls = '') => `<div class="cia-kpi ${cls}"><b>${v}</b><span>${l}</span></div>`;
  kpisEl.innerHTML = [
    kpi(runs.length.toLocaleString('es-PE'), 'respuestas de la IA'),
    kpi(leads.size.toLocaleString('es-PE'), 'leads atendidos'),
    kpi(fmtUsd(cost), 'costo estimado'),
    kpi(leads.size ? fmtUsd(cost / leads.size) : '—', 'costo por lead'),
    kpi(`${(sum(runs, (r) => r.tokens_in) / 1000).toFixed(0)}k / ${(sum(runs, (r) => r.tokens_out) / 1000).toFixed(0)}k`, 'tokens entrada / salida'),
    kpi(`${avgLat.toFixed(1)} s`, 'tiempo medio de respuesta'),
    kpi(runs.filter((r) => r.loop_detected).length, 'bucles detectados', runs.some((r) => r.loop_detected) ? 'is-warn' : ''),
    kpi(runs.filter((r) => r.blocked).length, 'bloqueadas (a una persona)', runs.some((r) => r.blocked) ? 'is-warn' : ''),
    kpi(runs.filter((r) => r.error).length, 'errores', runs.some((r) => r.error) ? 'is-bad' : ''),
  ].join('');

  // Por canal
  const vname = (id) => state.vendors.find((v) => v.id === id)?.name ?? 'Canal eliminado';
  const byVendor = new Map();
  for (const r of runs) {
    const k = r.source === 'lab' ? `lab:${r.vendor_id}` : r.vendor_id;
    if (!byVendor.has(k)) byVendor.set(k, []);
    byVendor.get(k).push(r);
  }
  document.getElementById('cia-audit-vendors').innerHTML = byVendor.size
    ? `<table class="cia-table"><thead><tr><th>Canal</th><th>Respuestas</th><th>Leads</th><th>Costo est.</th><th>Bucles</th><th>Errores</th></tr></thead><tbody>${[...byVendor.entries()]
        .map(([k, list]) => `<tr><td>${escapeHtml(vname(list[0].vendor_id))}${k.startsWith('lab:') ? ' <span class="muted">(laboratorio)</span>' : ''}</td><td>${list.length}</td><td>${new Set(list.map((r) => r.prospect_id).filter(Boolean)).size}</td><td>${fmtUsd(sum(list, aiRunCost))}</td><td>${list.filter((r) => r.loop_detected).length}</td><td>${list.filter((r) => r.error).length}</td></tr>`)
        .join('')}</tbody></table>`
    : '<p class="muted" style="margin:0;">Sin llamadas en este período.</p>';

  // Detalle (las 100 más recientes), con el nombre del lead
  const recent = runs.slice(0, 100);
  const ids = [...new Set(recent.map((r) => r.prospect_id).filter(Boolean))];
  const names = new Map();
  if (ids.length) {
    const { data: ps } = await supabase.from('prospects').select('id, nombre, phone').in('id', ids);
    for (const p of ps ?? []) names.set(p.id, p.nombre || p.phone);
  }
  document.getElementById('cia-audit-runs').innerHTML = recent.length
    ? `<table class="cia-table"><thead><tr><th>Fecha</th><th>Canal</th><th>Lead</th><th>Modelo</th><th>Tokens</th><th>Tiempo</th><th>Estado</th></tr></thead><tbody>${recent
        .map((r) => {
          const flags = [r.error ? `<span class="cia-flag is-bad" title="${escapeHtml(r.error)}">Error</span>` : '', r.loop_detected ? '<span class="cia-flag is-bad">Bucle</span>' : '', r.blocked ? '<span class="cia-flag is-bad">Bloqueada</span>' : '', r.source === 'lab' ? '<span class="cia-flag">Lab</span>' : ''].join('') || '<span class="cia-flag is-ok">OK</span>';
          return `<tr><td>${new Date(r.created_at).toLocaleString('es-PE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td><td>${escapeHtml(vname(r.vendor_id))}</td><td>${escapeHtml(names.get(r.prospect_id) ?? (r.source === 'lab' ? 'Prueba' : '—'))}</td><td>${escapeHtml(r.model ?? '—')}</td><td>${r.tokens_in ?? 0} / ${r.tokens_out ?? 0}</td><td>${r.latency_ms ? (r.latency_ms / 1000).toFixed(1) + ' s' : '—'}</td><td>${flags}</td></tr>`;
        })
        .join('')}</tbody></table>`
    : '<p class="muted" style="margin:0;">Sin llamadas en este período.</p>';
}
ciaTabLoaders.auditoria = loadCiaAudit;
['cia-audit-period', 'cia-audit-vendor', 'cia-audit-filter'].forEach((id) => document.getElementById(id)?.addEventListener('change', loadCiaAudit));
document.getElementById('cia-audit-refresh')?.addEventListener('click', loadCiaAudit);


// ── Versiones del prompt (prompt_versions) ──
const ciaPromptVendor = document.getElementById('cia-prompt-vendor');
const ciaPromptList = document.getElementById('cia-prompt-list');
let ciaPromptVersions = [];

async function loadCiaPrompts() {
  const cur = ciaPromptVendor.value;
  ciaPromptVendor.innerHTML = state.vendors.map((v) => `<option value="${v.id}">${escapeHtml(v.name)}</option>`).join('');
  if (cur && state.vendors.some((v) => v.id === cur)) ciaPromptVendor.value = cur;
  if (!ciaPromptVendor.value) {
    ciaPromptList.innerHTML = '<p class="muted">No hay canales.</p>';
    return;
  }
  ciaPromptList.innerHTML = '<p class="muted">Cargando…</p>';
  const { data, error } = await supabase
    .from('prompt_versions')
    .select('id, version, content, note, created_by_name, created_at')
    .eq('vendor_id', ciaPromptVendor.value)
    .order('version', { ascending: false })
    .limit(50);
  if (error) {
    ciaPromptList.innerHTML = `<p class="muted">No se pudo cargar: ${escapeHtml(error.message)}</p>`;
    return;
  }
  ciaPromptVersions = data ?? [];
  const canEdit = can('config.ai_settings');
  ciaPromptList.innerHTML = ciaPromptVersions.length
    ? ciaPromptVersions
        .map((v, i) => {
          const prev = ciaPromptVersions[i + 1];
          const len = (v.content ?? '').length;
          const diff = prev ? len - (prev.content ?? '').length : null;
          return `<div class="ag-card cia-version${i === 0 ? ' is-active' : ''}" data-version="${v.id}">
            <div class="cia-version-head">
              <b>Versión ${v.version}</b>${i === 0 ? ' <span class="cia-flag is-ok">Activa</span>' : ''}
              <span class="muted">${new Date(v.created_at).toLocaleString('es-PE', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}${v.created_by_name ? ` · ${escapeHtml(v.created_by_name)}` : ''}</span>
              <span class="muted">${len.toLocaleString('es-PE')} caracteres${diff === null ? '' : ` (${diff >= 0 ? '+' : ''}${diff.toLocaleString('es-PE')})`}</span>
            </div>
            ${v.note ? `<p class="cia-version-note">${escapeHtml(v.note)}</p>` : ''}
            <div class="cia-version-actions">
              <button type="button" class="btn btn-ghost" data-prompt-act="view">Ver texto</button>
              <button type="button" class="btn btn-ghost" data-prompt-act="lab">Probar en el laboratorio</button>
              ${i > 0 && canEdit ? '<button type="button" class="btn btn-ghost" data-prompt-act="restore">Restaurar esta versión</button>' : ''}
            </div>
            <pre class="cia-pre cia-pre-tall" hidden>${escapeHtml(v.content ?? '(vacío: usa el prompt por defecto)')}</pre>
          </div>`;
        })
        .join('')
    : '<p class="muted">Este canal todavía no tiene versiones guardadas.</p>';
}
ciaTabLoaders.prompts = loadCiaPrompts;
ciaPromptVendor?.addEventListener('change', loadCiaPrompts);

ciaPromptList?.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-prompt-act]');
  const card = ev.target.closest('[data-version]');
  if (!btn || !card) return;
  const v = ciaPromptVersions.find((x) => x.id === card.dataset.version);
  if (!v) return;
  const act = btn.dataset.promptAct;
  if (act === 'view') {
    const pre = card.querySelector('pre');
    pre.hidden = !pre.hidden;
    btn.textContent = pre.hidden ? 'Ver texto' : 'Ocultar texto';
  } else if (act === 'lab') {
    document.getElementById('cia-prompt-vendor').value = ciaPromptVendor.value;
    setCiaTab('lab');
    ciaLabVendor.value = ciaPromptVendor.value;
    ciaLabReset();
    const ta = document.getElementById('cia-lab-prompt');
    ta.value = v.content ?? '';
    ta.closest('details').open = true;
    notify(`Versión ${v.version} cargada en el laboratorio. Escribe un mensaje para probarla.`);
  } else if (act === 'restore') {
    if (!(await confirmDialog(`¿Restaurar la versión ${v.version}? El bot de este canal empezará a usarla en el próximo mensaje.`))) return;
    btn.disabled = true;
    try {
      const resp = await fetch(`${FUNCTIONS_URL}/update-vendor-ai`, {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({ vendor_id: ciaPromptVendor.value, system_prompt: v.content ?? '', prompt_note: `Restaurada desde la versión ${v.version}` }),
      });
      const d = await resp.json().catch(() => ({}));
      if (!resp.ok || d.error) throw new Error(d.error || `HTTP ${resp.status}`);
      const vendor = state.vendors.find((x) => x.id === ciaPromptVendor.value);
      if (vendor) vendor.system_prompt = v.content;
      notify(`Versión ${v.version} restaurada ✓`);
      await loadCiaPrompts();
    } catch (e) {
      notify(`No se pudo restaurar: ${e.message}`);
      btn.disabled = false;
    }
  }
});


// ── Lead scoring (followup_settings.scoring_*; señales en prospects.score_senales) ──
const SCORE_SIGNALS = [
  ['precio', 'Consulta de precios', '“¿cuánto cuesta?”'],
  ['cotizacion', 'Pide cotización', '“mándame una cotización”'],
  ['financiamiento', 'Financiamiento o inicial', '“¿tienen cuotas?”, “¿cuánto es la inicial?”'],
  ['documentacion', 'Documentación', '“¿tiene título?”, “¿está en SUNARP?”'],
  ['disponibilidad', 'Disponibilidad de lotes', '“¿qué lotes quedan?”'],
  ['visita', 'Quiere visitar', '“quiero ir a ver el terreno”'],
  ['fecha', 'Propone día u hora', '“el domingo”, “a las 10am”'],
  ['separacion', 'Quiere separar', '“quiero separar un lote”'],
  ['humano', 'Pide hablar con alguien', '“¿me pueden llamar?”'],
  ['cita', 'Se registró una cita', 'cita creada en la Agenda'],
  ['ficha', 'Abrió una ficha enviada', 'link con seguimiento'],
];
const SCORE_SIGNALS_RECLUT = [
  ['experiencia', 'Tiene experiencia en ventas', '“trabajé 2 años vendiendo”'],
  ['disponibilidad_horaria', 'Disponibilidad', '“puedo tiempo completo”'],
  ['cv', 'Envía o menciona su CV', '“te mando mi CV”'],
  ['pago', 'Pregunta por el pago', '“¿cuánto se gana?”'],
];
const SCORE_DEFAULTS = { precio: 10, cotizacion: 15, financiamiento: 10, documentacion: 10, disponibilidad: 10, visita: 20, fecha: 15, separacion: 30, humano: 10, cita: 20, ficha: 10, experiencia: 20, disponibilidad_horaria: 15, cv: 25, pago: 10 };
const SCORE_PERFIL_LABEL = { ventas: 'Ventas', reclutamiento: 'Reclutamiento', ninguno: 'Sin scoring' };
const ciaScoreStatus = document.getElementById('cia-score-status');

async function loadCiaScoring() {
  const [{ data: cfg }, { data: leads }] = await Promise.all([
    supabase.from('followup_settings').select('scoring_enabled, scoring_pesos, scoring_umbrales').maybeSingle(),
    supabase.from('prospects').select('score_senales').limit(5000),
  ]);
  const pesos = { ...SCORE_DEFAULTS, ...(cfg?.scoring_pesos ?? {}) };
  const umb = { tibio: 25, caliente: 50, prioritario: 80, ...(cfg?.scoring_umbrales ?? {}) };
  const counts = {};
  for (const l of leads ?? []) for (const s of l.score_senales ?? []) counts[s] = (counts[s] ?? 0) + 1;
  document.getElementById('cia-score-toggle').checked = Boolean(cfg?.scoring_enabled);
  const item = ([k, label, ex]) => `<label class="cia-score-item">
      <span><b>${label}</b><small class="muted">${ex} · ${counts[k] ?? 0} leads</small></span>
      <input type="number" min="0" max="100" data-score-key="${k}" value="${Number(pesos[k]) || 0}" /> <span class="muted">pts</span>
    </label>`;
  const canAdmin = state.me.isAdmin;
  document.getElementById('cia-score-weights').innerHTML = `
    <div class="cia-score-channels"><b>Perfil de señales por canal</b>${state.vendors
      .map((v) => `<label>${escapeHtml(v.name)} <select data-score-perfil="${v.id}" ${canAdmin ? '' : 'disabled'}>${Object.entries(SCORE_PERFIL_LABEL)
        .map(([k, l]) => `<option value="${k}" ${(v.scoring_perfil ?? 'ventas') === k ? 'selected' : ''}>${l}</option>`)
        .join('')}</select></label>`)
      .join('')}</div>
    <div class="cia-score-group">Señales de venta (también: cita registrada y ficha abierta)</div>
    ${SCORE_SIGNALS.map(item).join('')}
    <div class="cia-score-group">Señales de reclutamiento (y la entrevista agendada usa “Se registró una cita”)</div>
    ${SCORE_SIGNALS_RECLUT.map(item).join('')}`;
  document.getElementById('cia-score-tibio').value = umb.tibio;
  document.getElementById('cia-score-caliente').value = umb.caliente;
  document.getElementById('cia-score-prioritario').value = umb.prioritario;
  setScorePill();
  ciaScoreStatus.textContent = '';
  ciaScoreStatus.className = 'settings-status';
  document.getElementById('cia-score-apply').hidden = !state.me.isAdmin;
}
function setScorePill() {
  const on = document.getElementById('cia-score-toggle').checked;
  const pill = document.getElementById('cia-score-pill');
  pill.textContent = on ? 'Activo' : 'Inactivo';
  pill.classList.toggle('is-on', on);
}
ciaTabLoaders.scoring = loadCiaScoring;
document.getElementById('cia-score-toggle')?.addEventListener('change', setScorePill);

async function saveCiaScoring() {
  const num = (id) => Math.max(1, Math.min(100, Number(document.getElementById(id).value) || 0));
  const umb = { tibio: num('cia-score-tibio'), caliente: num('cia-score-caliente'), prioritario: num('cia-score-prioritario') };
  if (!(umb.tibio < umb.caliente && umb.caliente <= umb.prioritario)) {
    ciaScoreStatus.textContent = 'Los umbrales deben ir de menor a mayor: Tibio < Caliente ≤ Prioritario.';
    ciaScoreStatus.className = 'settings-status err';
    return false;
  }
  const pesos = {};
  document.querySelectorAll('[data-score-key]').forEach((i) => (pesos[i.dataset.scoreKey] = Math.max(0, Math.min(100, Number(i.value) || 0))));
  ciaScoreStatus.textContent = 'Guardando…';
  ciaScoreStatus.className = 'settings-status';
  const { error } = await supabase.from('followup_settings').upsert(
    { organization_id: state.me.organization.id, scoring_enabled: document.getElementById('cia-score-toggle').checked, scoring_pesos: pesos, scoring_umbrales: umb },
    { onConflict: 'organization_id' }
  );
  if (error) {
    ciaScoreStatus.textContent = `Error: ${error.message}`;
    ciaScoreStatus.className = 'settings-status err';
    return false;
  }
  ciaScoreStatus.textContent = 'Guardado ✓ Aplica a los mensajes nuevos.';
  ciaScoreStatus.className = 'settings-status ok';
  return true;
}
document.getElementById('cia-score-save')?.addEventListener('click', saveCiaScoring);
document.getElementById('cia-score-apply')?.addEventListener('click', async () => {
  if (!document.getElementById('cia-score-toggle').checked) {
    ciaScoreStatus.textContent = 'Activa el scoring antes de aplicarlo.';
    ciaScoreStatus.className = 'settings-status err';
    return;
  }
  if (!(await confirmDialog('¿Recalcular todos los leads con esta configuración? Las etiquetas solo suben; no se crean tareas ni resúmenes por este recálculo.'))) return;
  if (!(await saveCiaScoring())) return;
  ciaScoreStatus.textContent = 'Recalculando…';
  const { data, error } = await supabase.rpc('recompute_lead_scores');
  if (error) {
    ciaScoreStatus.textContent = `Error: ${error.message}`;
    ciaScoreStatus.className = 'settings-status err';
    return;
  }
  const d = data ?? {};
  ciaScoreStatus.textContent = `Listo ✓ Calificados: ${d.CALIFICADO ?? 0} · Tibios: ${d.TIBIO ?? 0} · Fríos: ${d.FRIO ?? 0}`;
  ciaScoreStatus.className = 'settings-status ok';
});


// ── Métricas: rendimiento de la IA (rpc ai_metrics; mismo período que el resto de la vista) ──
let mxAiToken = 0;
async function loadMxAi(range) {
  const el = document.getElementById('mx-ai');
  if (!el) return;
  const token = ++mxAiToken;
  const from = mxState.period === 'all' ? mxState.allFrom || '2020-01-01' : range.from;
  el.innerHTML = '<div class="ag-day-head"><h3>Rendimiento de la IA</h3></div><p class="muted" style="padding:0 18px 16px;">Cargando…</p>';
  const { data, error } = await supabase.rpc('ai_metrics', { p_from: from, p_to: range.to });
  if (token !== mxAiToken) return;
  if (error) {
    el.innerHTML = `<div class="ag-day-head"><h3>Rendimiento de la IA</h3></div><p class="muted" style="padding:0 18px 16px;">No se pudo cargar: ${escapeHtml(error.message)}</p>`;
    return;
  }
  const d = data ?? {};
  const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');
  const cost = (d.tokens ?? []).reduce((acc, t) => {
    const c = aiRunCost({ model: t.model, tokens_in: t.in, tokens_out: t.out });
    return c === null ? acc : acc + c;
  }, 0);
  const secs = d.resp_mediana_s;
  const respTxt = secs == null ? '—' : secs < 90 ? `${Math.round(secs)} s` : `${Math.round(secs / 60)} min`;
  const kpi = (v, l, hint = '') => `<div class="cia-kpi"><b>${v}</b><span>${l}</span>${hint ? `<small class="muted">${hint}</small>` : ''}</div>`;
  el.innerHTML = `
    <div class="ag-day-head"><h3>Rendimiento de la IA</h3></div>
    <div class="cia-kpis mx-ai-kpis">
      ${kpi((d.leads_ia ?? 0).toLocaleString('es-PE'), 'leads atendidos por la IA', `${(d.respuestas_ia ?? 0).toLocaleString('es-PE')} respuestas`)}
      ${kpi(respTxt, 'tiempo de respuesta (mediana)')}
      ${kpi(pct(d.citas_leads_ia ?? 0, d.leads_ia ?? 0), 'conversión a cita', `${d.citas_leads_ia ?? 0} citas de leads de la IA`)}
      ${kpi(pct(d.asistio ?? 0, (d.asistio ?? 0) + (d.no_asistio ?? 0)), 'asistencia a citas', `${d.asistio ?? 0} asistieron · ${d.no_asistio ?? 0} no`)}
      ${kpi(pct(d.ventas_leads_ia ?? 0, d.leads_ia ?? 0), 'conversión a venta', `${d.ventas_leads_ia ?? 0} ventas de leads de la IA`)}
      ${kpi(d.derivados ?? 0, 'derivados a un asesor')}
      ${kpi((d.bucles ?? 0) + (d.ia_trabada ?? 0), 'bucles / IA trabada', `${d.errores ?? 0} errores`)}
      ${kpi(d.runs ? fmtUsd(cost) : '—', 'costo IA estimado', d.runs && d.leads_ia ? `${fmtUsd(cost / d.leads_ia)} por lead` : 'solo canales con IA mejorada')}
    </div>`;
}


// ── Ficha del prospecto (núcleo universal + campos del rubro; migración 20261201500000) ──
const ciFichaEl = document.getElementById('ci-ficha');
const FICHA_MONEY = /(precio|inicial|cuota|monto|saldo)/;
const ENVIADO_LABEL = { ubicacion: 'Ubicación', video: 'Video', brochure: 'Brochure', fotos: 'Fotos', cotizacion: 'Cotización', documentos: 'Documentos', temario: 'Temario', catalogo: 'Catálogo' };

function fichaTemp(p) {
  if ((p.etiquetas ?? []).includes('Prioritario')) return ['Prioritario', 'is-hot'];
  return { CALIFICADO: ['Caliente', 'is-hot'], TIBIO: ['Tibio', 'is-warm'], DESCARTADO: ['Descartado', 'is-cold'] }[p.label] ?? ['Frío', 'is-cold'];
}

function fichaEstado(p) {
  const m = p.memoria ?? {};
  if (p.aviso_derivado || p.ia_pausa_motivo === 'derivado') return 'Derivado a asesor';
  if (m.modo === 'agendamiento') return 'Cita en coordinación';
  if (m.modo === 'cita_registrada') return 'Cita registrada';
  return etapaLabel(p.etapa);
}

function fichaValue(field, value, values) {
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  if (field.field_type === 'number' && field.key && FICHA_MONEY.test(field.key)) {
    const monedaField = state.customFields.find((f) => f.key === 'moneda');
    const cur = monedaField ? values[monedaField.id] : null;
    const prefix = cur === 'USD' ? 'US$' : 'S/';
    return `${prefix}${Number(value).toLocaleString('es-PE', { maximumFractionDigits: 2 })}`;
  }
  if (field.field_type === 'number' && /metraje|area/.test(field.key ?? '')) return `${Number(value).toLocaleString('es-PE')} m²`;
  if (field.field_type === 'number' && /plazo/.test(field.key ?? '')) return `${value} meses`;
  return String(value);
}

function renderFicha(p) {
  if (!ciFichaEl || !p) return;
  const m = p.memoria ?? {};
  const values = p.custom_field_values ?? {};
  const meta = p.custom_field_meta ?? {};
  const [tempLabel, tempCls] = fichaTemp(p);
  const row = (label, value, badge = '') => (value === null || value === undefined || value === '' ? '' : `<div class="ficha-row"><span>${escapeHtml(label)}</span><b>${escapeHtml(String(value))}${badge}</b></div>`);

  const cita = m.cita ?? {};
  const citaTxt = [cita.tipo, cita.fecha, cita.hora].filter(Boolean).join(' · ');
  const enviados = Object.entries(m.enviado ?? {}).filter(([, v]) => v === true).map(([k]) => ENVIADO_LABEL[k] ?? k.replace(/_/g, ' '));
  const nucleo = [
    row('Nombre', p.nombre),
    row('Presupuesto', p.presupuesto ? fmtMoney(p.presupuesto, p.presupuesto_moneda) : ''),
    row('Intención', m.intencion),
    row('Estado', fichaEstado(p)),
    row('Cita', citaTxt),
    row('Movilidad', cita.movilidad),
    row('Asistentes', cita.asistentes),
    row('Confirmar por', cita.canal_confirmacion),
    enviados.length ? `<div class="ficha-row"><span>Material enviado</span><b>${enviados.map((e) => `<span class="ficha-chip">✓ ${escapeHtml(e)}</span>`).join('')}</b></div>` : '',
  ].join('');

  // Campos del rubro, agrupados por categoría (solo los que tienen valor).
  const groups = new Map();
  for (const f of state.customFields.filter((x) => visibleForVendor(x, p.vendor_id))) {
    const v = values[f.id];
    if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) continue;
    const cat = f.category || 'Otros datos';
    if (!groups.has(cat)) groups.set(cat, []);
    const origin = meta[f.id]?.origen === 'asesor' ? '<i class="ficha-origin is-human" title="Confirmado por un asesor">✓</i>' : meta[f.id]?.origen === 'ia' ? '<i class="ficha-origin" title="Lo llenó la IA">IA</i>' : '';
    groups.get(cat).push(row(f.name, fichaValue(f, v, values), origin));
  }
  const rubro = [...groups.entries()].map(([cat, rows]) => `<div class="ficha-cat">${escapeHtml(cat)}</div>${rows.join('')}`).join('');
  const next = m.proxima_accion || (m.pendiente ? `Conseguir: ${m.pendiente}` : '');

  ciFichaEl.innerHTML =
    nucleo || rubro
      ? `<div class="ficha-head"><span class="ficha-temp ${tempCls}">${tempLabel}</span>${m.actualizado_at ? `<small class="muted">Actualizada ${agTimeAgo(m.actualizado_at)}</small>` : ''}</div>
         ${nucleo}${rubro}
         ${next ? `<div class="ficha-next"><span>Siguiente acción comercial</span><b>${escapeHtml(next)}</b></div>` : ''}
         <button type="button" class="ci-add-btn" id="ci-ficha-edit">✎ Corregir o confirmar datos</button>`
      : '<p class="muted" style="margin:0;">La ficha se llena sola cuando la IA conversa con el lead (canales con IA mejorada). También puedes completar los campos abajo.</p>';
}

ciFichaEl?.addEventListener('click', (ev) => {
  if (!ev.target.closest('#ci-ficha-edit')) return;
  const sec = ciCustomFieldsList.closest('details');
  if (sec) {
    sec.open = true;
    sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
});

// Lo que un asesor cambia o confirma en los campos queda como "asesor": la IA ya no lo sobrescribe.
function fichaMetaAfterHumanEdit(prospectId) {
  const p = state.channelProspects.find((x) => x.id === prospectId);
  const before = p?.custom_field_values ?? {};
  const meta = { ...(p?.custom_field_meta ?? {}) };
  const now = new Date().toISOString();
  for (const [id, v] of Object.entries(state.ciCustomValues)) {
    if (JSON.stringify(before[id] ?? null) !== JSON.stringify(v ?? null)) meta[id] = { origen: 'asesor', at: now };
  }
  return meta;
}

// ── Centro IA › Ficha: plantilla por rubro y campos que llena la IA ──
const RUBRO_LABEL = { lotes: 'Terrenos y lotes', inmobiliaria: 'Inmobiliaria', autos: 'Autos', educacion: 'Educación', salud: 'Salud y estética', servicios: 'Servicios', reclutamiento: 'Reclutamiento de asesores' };
async function loadCiaFicha() {
  await loadCustomFields();
  const { data: org } = await supabase.from('organizations').select('rubro').eq('id', state.me.organization.id).maybeSingle();
  const pill = document.getElementById('cia-ficha-rubro');
  const rubros = [...new Set(state.vendors.map((v) => v.rubro).filter(Boolean))];
  pill.textContent = rubros.length ? rubros.map((r) => RUBRO_LABEL[r] ?? r).join(' · ') : org?.rubro ? RUBRO_LABEL[org.rubro] ?? org.rubro : 'Sin rubro';
  pill.classList.toggle('is-on', Boolean(rubros.length || org?.rubro));
  const chSel = document.getElementById('cia-ficha-channel');
  const curCh = chSel.value;
  chSel.innerHTML = '<option value="">Todos los canales</option>' + state.vendors.map((v) => `<option value="${v.id}">${escapeHtml(v.name)}${v.rubro ? ` (${escapeHtml(RUBRO_LABEL[v.rubro] ?? v.rubro)})` : ''}</option>`).join('');
  if (curCh) chSel.value = curCh;
  document.querySelectorAll('#view-centro-ia [data-admin-only]').forEach((el) => (el.hidden = !state.me.isAdmin));
  const canEdit = can('leads.edit');
  const list = document.getElementById('cia-ficha-fields');
  list.innerHTML = state.customFields.length
    ? `<table class="cia-table cia-ficha-table"><thead><tr><th></th><th>Campo</th><th>Canales</th><th>Categoría</th><th>La IA lo llena</th><th>Instrucción para la IA</th><th></th></tr></thead><tbody>${state.customFields
        .map(
          (f, i) => `<tr data-cf="${f.id}">
          <td class="cia-move"><button type="button" class="btn-icon" data-cf-act="up" ${i === 0 || !canEdit ? 'disabled' : ''} aria-label="Subir">▲</button><button type="button" class="btn-icon" data-cf-act="down" ${i === state.customFields.length - 1 || !canEdit ? 'disabled' : ''} aria-label="Bajar">▼</button></td>
          <td><b>${escapeHtml(f.name)}</b><br><small class="muted">${escapeHtml(cfType(f.field_type).label)}${f.key ? ` · ${escapeHtml(f.key)}` : ''}</small></td>
          <td>${fieldChannelsControl(f, canEdit)}</td>
          <td><input type="text" data-cf-field="category" maxlength="40" value="${escapeHtml(f.category ?? '')}" placeholder="Otros datos" ${canEdit ? '' : 'disabled'} /></td>
          <td><input type="checkbox" data-cf-field="ai_fill" ${f.ai_fill ? 'checked' : ''} ${canEdit && f.key ? '' : 'disabled'} title="${f.key ? '' : 'Los campos creados a mano necesitan una clave: vuelve a crearlo desde una plantilla'}" /></td>
          <td><input type="text" data-cf-field="ai_hint" maxlength="200" value="${escapeHtml(f.ai_hint ?? '')}" placeholder="Qué debe anotar la IA" ${canEdit ? '' : 'disabled'} /></td>
          <td>${canEdit ? '<button type="button" class="btn-icon" data-cf-act="delete" title="Eliminar campo" aria-label="Eliminar campo">🗑</button>' : ''}</td>
        </tr>`
        )
        .join('')}</tbody></table>`
    : '<p class="muted" style="margin:0;">Todavía no hay campos. Carga la plantilla de tu rubro.</p>';
}
ciaTabLoaders.ficha = loadCiaFicha;

document.getElementById('cia-ficha-apply')?.addEventListener('click', async () => {
  const rubro = document.getElementById('cia-ficha-template').value;
  const chId = document.getElementById('cia-ficha-channel').value;
  const chName = state.vendors.find((v) => v.id === chId)?.name;
  const st = document.getElementById('cia-ficha-status');
  if (rubro === 'reclutamiento' && !chId) {
    st.textContent = 'Elige el canal de reclutamiento.';
    st.className = 'settings-status err';
    return;
  }
  const extra = rubro === 'reclutamiento' ? ' También crea su embudo (Entrevista agendada, Entrevistado, En capacitación, Incorporado), oculta en ese canal las columnas de venta y usa el scoring de reclutamiento.' : '';
  if (!(await confirmDialog(`¿Cargar "${RUBRO_LABEL[rubro]}" en ${chName ? `el canal "${chName}"` : 'todos los canales'}? Se agregan sus campos (sin duplicar) y la IA empezará a llenarlos.${extra}`))) return;
  st.textContent = 'Cargando…';
  st.className = 'settings-status';
  const { data, error } = await supabase.rpc('apply_rubro_template', { p_rubro: rubro, p_vendor_ids: chId ? [chId] : [] });
  if (error) {
    st.textContent = `Error: ${error.message}`;
    st.className = 'settings-status err';
    return;
  }
  st.textContent = `Listo ✓ ${data} campos nuevos`;
  st.className = 'settings-status ok';
  await Promise.all([loadVendors(), loadStages()]);
  await loadCiaFicha();
});

const ciaFichaFields = document.getElementById('cia-ficha-fields');
ciaFichaFields?.addEventListener('change', async (ev) => {
  const input = ev.target.closest('[data-cf-field]');
  const tr = ev.target.closest('[data-cf]');
  if (!input || !tr) return;
  const field = input.dataset.cfField;
  const value = input.type === 'checkbox' ? input.checked : input.value.trim() || null;
  const { error } = await supabase.from('custom_fields').update({ [field]: value }).eq('id', tr.dataset.cf);
  if (error) return notify(`No se pudo guardar: ${error.message}`);
  const f = state.customFields.find((x) => x.id === tr.dataset.cf);
  if (f) f[field] = value;
  toast('Guardado', 'ok');
});
ciaFichaFields?.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-cf-act]');
  const tr = ev.target.closest('[data-cf]');
  if (!btn || !tr) return;
  const i = state.customFields.findIndex((f) => f.id === tr.dataset.cf);
  const act = btn.dataset.cfAct;
  if (act === 'delete') {
    const f = state.customFields[i];
    if (!(await confirmDialog(`¿Eliminar el campo "${f.name}"? Los valores que ya tengan los leads dejan de mostrarse.`))) return;
    const { error } = await supabase.from('custom_fields').delete().eq('id', f.id);
    if (error) return notify(`No se pudo eliminar: ${error.message}`);
    return loadCiaFicha();
  }
  const j = act === 'up' ? i - 1 : i + 1;
  if (j < 0 || j >= state.customFields.length) return;
  const list = [...state.customFields];
  [list[i], list[j]] = [list[j], list[i]];
  const results = await Promise.all(list.map((f, k) => supabase.from('custom_fields').update({ position: (k + 1) * 10 }).eq('id', f.id)));
  const failed = results.find((r) => r.error);
  if (failed) notify(`No se pudo reordenar: ${failed.error.message}`);
  await loadCiaFicha();
});


// Resumen corto de la ficha para la Agenda: datos del rubro + siguiente acción.
function agFichaSnippet(r) {
  const values = r.custom_field_values ?? {};
  const chips = state.customFields
    .filter((f) => visibleForVendor(f, r.vendor_id))
    .filter((f) => values[f.id] !== undefined && values[f.id] !== null && values[f.id] !== '')
    .slice(0, 4)
    .map((f) => `<span class="ag-chip">${escapeHtml(fichaValue(f, values[f.id], values))}</span>`)
    .join(' ');
  const next = r.memoria?.proxima_accion;
  if (!chips && !next) return '';
  return `<div class="ag-ficha">${chips ? `<div class="ag-ficha-chips">${chips}</div>` : ''}${next ? `<div class="ag-why"><span>➡️</span><div><b>Siguiente acción:</b> ${escapeHtml(next)}</div></div>` : ''}</div>`;
}


// Canales de un campo de la ficha: vendor_ids vacío = todos.
function fieldChannelsControl(f, canEdit) {
  if (state.vendors.length < 2) return '<span class="muted">Todos</span>';
  const all = !f.vendor_ids?.length;
  const label = all ? 'Todos' : f.vendor_ids.map((id) => state.vendors.find((v) => v.id === id)?.name).filter(Boolean).join(', ') || '—';
  return `<details class="stage-ch"><summary>${escapeHtml(label)}</summary>${state.vendors
    .map((v) => `<label><input type="checkbox" data-cf-ch="${f.id}" value="${v.id}" ${all || f.vendor_ids.includes(v.id) ? 'checked' : ''} ${canEdit ? '' : 'disabled'} /> ${escapeHtml(v.name)}</label>`)
    .join('')}</details>`;
}
document.getElementById('cia-ficha-fields')?.addEventListener('change', async (ev) => {
  const cb = ev.target.closest('[data-cf-ch]');
  if (!cb) return;
  ev.stopPropagation();
  const id = cb.dataset.cfCh;
  const checked = [...document.querySelectorAll(`[data-cf-ch="${id}"]:checked`)].map((c) => c.value);
  const vendor_ids = checked.length === state.vendors.length ? [] : checked;
  if (!checked.length) {
    cb.checked = true;
    return notify('El campo debe verse al menos en un canal (o elimínalo).');
  }
  const { error } = await supabase.from('custom_fields').update({ vendor_ids }).eq('id', id);
  if (error) return notify(`No se pudo guardar: ${error.message}`);
  const f = state.customFields.find((x) => x.id === id);
  if (f) f.vendor_ids = vendor_ids;
  toast('Guardado', 'ok');
  loadCiaFicha();
}, true);

document.getElementById('cia-score-weights')?.addEventListener('change', async (ev) => {
  const sel = ev.target.closest('[data-score-perfil]');
  if (!sel) return;
  const { error } = await supabase.from('vendors').update({ scoring_perfil: sel.value }).eq('id', sel.dataset.scorePerfil);
  if (error) return notify(`No se pudo guardar: ${error.message}`);
  const v = state.vendors.find((x) => x.id === sel.dataset.scorePerfil);
  if (v) v.scoring_perfil = sel.value;
  toast(`Scoring de ${v?.name ?? 'canal'}: ${SCORE_PERFIL_LABEL[sel.value]}`, 'ok');
});
