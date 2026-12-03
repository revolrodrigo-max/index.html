/**
 * Proxy de Agendas Calendly — Dashboard COO Testo Boost — Google Apps Script
 *
 * Qué hace:
 *  1. syncAgendas() — consulta la API de Calendly de las dos cuentas, baja todos
 *     los agendamientos (paciente, profesional/host, evento, fecha, estado,
 *     cancelaciones, no-shows) y los guarda en una planilla de Google Sheets
 *     que funciona como REGISTRO HISTÓRICO permanente (nunca borra filas viejas).
 *  2. doGet() — expone ese registro como JSON para la pestaña "Agendas" del dashboard.
 *  3. instalarTrigger() — deja el sync corriendo automáticamente cada hora.
 *  4. Hoja "PACIENTES ONB" — equipo asignado y estudios de cada paciente de
 *     onboarding (ONB = sesión de 60 min de Luciana Labarthe), cargados a mano
 *     desde la pestaña "Pacientes ONB" del dashboard (doPost con tipo 'onb').
 *     Se crea sola en la misma planilla la primera vez que se usa.
 *
 * INSTALACIÓN (una sola vez):
 *  1. En CADA cuenta de Calendly: Integrations & apps → API & webhooks →
 *     Personal Access Token → generar y copiar el token.
 *  2. https://script.google.com → Nuevo proyecto → pegar este archivo completo.
 *  3. Configuración del proyecto (engranaje) → Propiedades del script → agregar:
 *       CALENDLY_TOKEN_EQ2 = <token de la cuenta del Equipo 2>
 *       CALENDLY_TOKEN_EQ3 = <token de la cuenta del Equipo 3>
 *  4. Ejecutar una vez syncAgendas (botón ▶) y autorizar permisos.
 *     La planilla "Agendas Calendly — Testo Boost" se crea sola en tu Drive.
 *  5. Ejecutar una vez instalarTrigger → queda sincronizando cada hora.
 *  6. Implementar → Nueva implementación → Aplicación web →
 *     "Ejecutar como: yo" y "Acceso: cualquier persona" → Implementar.
 *  7. Copiar la URL que termina en /exec y pegarla en la constante
 *     CALENDLY_AGENDAS_URL del index.html del dashboard.
 */

// Para agregar otra cuenta: sumar una entrada acá y su token en Propiedades del script.
// "pros" mapea el UUID de usuario de Calendly → nombre/rol que usa el dashboard
// (también acepta '@' + nombre de perfil, ej. '@amparo-testoboost', y lo resuelve solo;
// "control" = slug del evento de control de ese profesional, si lo tiene)
// (mismo mapeo que los proxies de disponibilidad). Es necesario porque algunos
// eventos figuran hosteados por la cuenta madre ("Testo Boost Agendas" /
// "testo-equipo3") y no por el profesional real.
const CUENTAS = [
  {
    etiqueta: 'Equipo 2',
    propToken: 'CALENDLY_TOKEN_EQ2',
    pros: {
      '72d3dbf1-ea9a-44b3-bc35-88838f2db017': { nombre: 'Martín Asís (Tino)', rol: 'Coach' },
      'a3a01f0f-457c-44fd-b6e2-37361f23ad45': { nombre: 'Majo', rol: 'Nutricionista' },
      'c4a624a6-487b-426f-b855-f70d70d6b8c7': { nombre: 'Doc Alí', rol: 'Médico' },
      '7abeadfc-6406-4136-be7d-8bb3258b8753': { nombre: 'Luciana Labarthe', rol: 'Profesional' },
      '@santiagonavarro-testoboost': { nombre: 'Santiago Navarro', rol: 'Entrenador', control: 'sesion-de-control-santiago-navarro' },
    },
  },
  {
    etiqueta: 'Equipo 3',
    propToken: 'CALENDLY_TOKEN_EQ3',
    pros: {
      'be8fcfb5-c19b-4f61-9e74-293cdc7ba818': { nombre: 'Dra. Liliana Bargi', rol: 'Médico' },
      '8b26b698-f564-4100-ad65-16ec59a94d5a': { nombre: 'Tomas Bellatti', rol: 'Coach' },
      'c25515f6-6765-4e14-8732-69abb23e47ed': { nombre: 'Juliana Selvaggi', rol: 'Nutricionista' },
      '98416f98-90d8-4892-acce-4ba13b74d886': { nombre: 'Mario Danieli', rol: 'Coach' },
      '99234c0c-75ea-4dbd-b270-24ec34f0ea0e': { nombre: 'Martín Alves', rol: 'Entrenador' },
      'becb68d0-fe18-4fda-af7e-439c5837e1f8': { nombre: 'Juan Cruz Primus', rol: 'Entrenador' },
      '@amparo-testoboost': { nombre: 'Amparo García', rol: 'Nutricionista', control: 'new-meeting' },
    },
  },
];

// CUOTA: cada evento re-consultado cuesta 1 llamada urlfetch (sus invitados), y la cuota
// diaria (~20.000) es compartida por TODOS los proyectos de Apps Script de la cuenta.
// Antes el sync horario re-consultaba ~1.200 eventos (60 días atrás + 60 adelante) =
// ~29.000 llamadas/día → agotaba la cuota y dejaba sin datos a los demás proxies.
// Ahora el sync es incremental: solo pide los invitados de eventos nuevos, de los que
// cambiaron en Calendly (updated_at distinto) y de los últimos DIAS_REVISAR días
// (para levantar no-shows). Lo histórico ya está en el registro y no se borra.
const DIAS_ATRAS = 21;     // ventana de sincronización hacia atrás
const DIAS_ADELANTE = 60;  // y hacia adelante (lo anterior ya sincronizado se conserva)
const DIAS_REVISAR = 3;    // eventos de los últimos N días se re-consultan siempre
const CACHE_GET = 'agendas_v2'; // respuesta de doGet cacheada (se invalida en cada sync y cada marca)
const TZ = 'America/Argentina/Buenos_Aires';
const NOMBRE_PLANILLA = 'Agendas Calendly — Testo Boost';
const NOMBRE_HOJA = 'AGENDAS';
// ASISTIO y REPORTADO son marcas manuales de dirección (se setean desde la
// pestaña Agendas del dashboard vía doPost) — el sync las preserva siempre.
const HEADERS = [
  'CUENTA', 'PROFESIONAL', 'ROL', 'EVENTO', 'PACIENTE', 'NOMBRE', 'APELLIDO', 'EMAIL',
  'FECHA', 'HORA', 'ESTADO', 'NO SHOW', 'CREADO', 'MOTIVO CANCELACIÓN',
  'EVENT_URI', 'INVITEE_URI', 'ULTIMO_SYNC', 'ASISTIO', 'REPORTADO', 'TIPO',
  'EVENT_UPDATED', // updated_at del evento en Calendly (ms) — para saber si hay que re-consultarlo
];
// Columnas que no viajan al dashboard (uso interno del sync)
const COLUMNAS_INTERNAS = ['EVENT_URI', 'ULTIMO_SYNC', 'EVENT_UPDATED'];

// Pestaña "Pacientes ONB" del dashboard: datos que Calendly no trae y se cargan a
// mano por paciente de onboarding (a qué equipo va y si ya envió sus estudios).
// Vive en su propia hoja de la misma planilla, así el sync de AGENDAS no la toca.
const NOMBRE_HOJA_ONB = 'PACIENTES ONB';
const HEADERS_ONB = ['INVITEE_URI', 'PACIENTE', 'EMAIL', 'FECHA ONB', 'EQUIPO', 'ESTUDIOS', 'ACTUALIZADO'];
const VALORES_ONB = {
  EQUIPO: ['Equipo 1', 'Equipo 2', 'Equipo 3', ''],
  ESTUDIOS: ['SI', 'NO', ''],
};

/* ══════════════ API Calendly ══════════════ */

function apiGet_(url, token) {
  const resp = UrlFetchApp.fetch(url, {
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true,
  });
  const code = resp.getResponseCode();
  const data = JSON.parse(resp.getContentText() || '{}');
  if (code !== 200) {
    throw new Error('Calendly HTTP ' + code + ': ' + ((data.message || data.title || '') + ' — ' + url));
  }
  return data;
}

// Lista eventos agendados con paginación. Intenta a nivel organización (trae los
// eventos de todos los miembros); si el token no tiene permiso, cae a nivel usuario.
function listarEventos_(token, me) {
  const min = new Date(Date.now() - DIAS_ATRAS * 86400000).toISOString();
  const max = new Date(Date.now() + DIAS_ADELANTE * 86400000).toISOString();
  const base = 'https://api.calendly.com/scheduled_events?count=100&sort=start_time:asc'
    + '&min_start_time=' + encodeURIComponent(min)
    + '&max_start_time=' + encodeURIComponent(max);

  const alcances = [
    base + '&organization=' + encodeURIComponent(me.current_organization),
    base + '&user=' + encodeURIComponent(me.uri),
  ];
  for (let a = 0; a < alcances.length; a++) {
    try {
      const eventos = [];
      let url = alcances[a];
      for (let pag = 0; pag < 30 && url; pag++) {
        const data = apiGet_(url, token);
        eventos.push.apply(eventos, data.collection || []);
        url = data.pagination && data.pagination.next_page ? data.pagination.next_page : null;
      }
      return eventos;
    } catch (e) {
      if (a === alcances.length - 1) throw e;
      // Sin permiso de organización → probar alcance usuario
    }
  }
  return [];
}

// Trae los invitados de todos los eventos en paralelo (lotes de 40).
function listarInvitados_(eventos, token) {
  const porEvento = {}; // event_uri → invitees[]
  for (let i = 0; i < eventos.length; i += 40) {
    const lote = eventos.slice(i, i + 40);
    const respuestas = UrlFetchApp.fetchAll(lote.map(function (ev) {
      return {
        url: ev.uri + '/invitees?count=100',
        headers: { Authorization: 'Bearer ' + token },
        muteHttpExceptions: true,
      };
    }));
    respuestas.forEach(function (resp, j) {
      if (resp.getResponseCode() !== 200) return;
      const data = JSON.parse(resp.getContentText() || '{}');
      porEvento[lote[j].uri] = data.collection || [];
    });
  }
  return porEvento;
}

// Resuelve los profesionales cargados como '@perfil' a su UUID, usando la lista de
// miembros de la cuenta. Devuelve un mapa UUID → profesional (los que ya vienen por
// UUID pasan tal cual).
function resolverPerfiles_(token, org, pros) {
  const out = {};
  const pendientes = [];
  Object.keys(pros).forEach(function (k) {
    if (k.charAt(0) === '@') pendientes.push(k); else out[k] = pros[k];
  });
  if (!pendientes.length) return out;
  try {
    const porPerfil = {};
    const data = apiGet_('https://api.calendly.com/organization_memberships?count=100&organization=' + encodeURIComponent(org), token);
    (data.collection || []).forEach(function (m) { porPerfil[m.user.slug] = String(m.user.uri).split('/').pop(); });
    pendientes.forEach(function (k) {
      const uuid = porPerfil[k.slice(1)];
      if (uuid) out[uuid] = pros[k];
      else console.warn('Perfil de Calendly no encontrado: ' + k.slice(1));
    });
  } catch (e) {
    console.warn('No se pudieron resolver los perfiles ' + pendientes.join(', ') + ': ' + e.message);
  }
  return out;
}

// URIs de los tipos de evento que son "control". Un evento es de control si es el
// slug de control indicado para su dueño, o (si el dueño no tiene uno indicado) si su
// nombre o slug dice "control". Si la cuenta no deja listar tipos, devuelve {} y el
// sync clasifica por el nombre del evento.
function tiposControl_(token, org, pros) {
  const set = {};
  try {
    let url = 'https://api.calendly.com/event_types?count=100&organization=' + encodeURIComponent(org);
    for (let pag = 0; pag < 10 && url; pag++) {
      const data = apiGet_(url, token);
      (data.collection || []).forEach(function (et) {
        const owner = String((et.profile && et.profile.owner) || '').split('/').pop();
        const p = pros[owner];
        const slug = String(et.slug || '');
        const esControl = (p && p.control) ? slug === p.control : /control/i.test(slug + ' ' + (et.name || ''));
        if (esControl) set[et.uri] = true;
      });
      url = data.pagination && data.pagination.next_page ? data.pagination.next_page : null;
    }
  } catch (e) {
    console.warn('No se pudieron listar los tipos de evento: ' + e.message);
  }
  return set;
}

function tipoEvento_(ev, prof, controlSet) {
  if (controlSet[ev.event_type]) return 'Control';
  if (prof.control) return 'Sesión';
  return /control/i.test(ev.name || '') ? 'Control' : 'Sesión';
}

// El profesional real: primer host del evento que figure en el mapeo "pros".
// Si ninguno está mapeado (profesional nuevo), usa el nombre que reporta Calendly
// para no perder el dato — conviene agregarlo al mapeo cuando aparezca.
function resolverProfesional_(ev, pros) {
  const ms = ev.event_memberships || [];
  for (let i = 0; i < ms.length; i++) {
    const uuid = String(ms[i].user || '').split('/').pop();
    if (pros[uuid]) return pros[uuid];
  }
  const fallback = ms.length ? (ms[0].user_name || ms[0].user_email || '') : '';
  return { nombre: fallback, rol: '' };
}

/* ══════════════ SYNC (correr con trigger horario) ══════════════ */

function syncAgendas() {
  sincronizar_(false);
}

// Re-consulta TODOS los eventos de la ventana (usar a mano si se cambió el mapeo de
// profesionales y hay que re-etiquetar agendas viejas). Gasta ~1.200 llamadas.
function syncCompleto() {
  sincronizar_(true);
}

function sincronizar_(completo) {
  const props = PropertiesService.getScriptProperties();
  const ahora = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');
  const nuevas = {}; // INVITEE_URI → fila

  // Registro actual: versión (updated_at) guardada de cada evento
  const hoja = obtenerHoja_();
  let existentes = hoja.getLastRow() > 1
    ? hoja.getRange(2, 1, hoja.getLastRow() - 1, HEADERS.length).getValues()
    : [];
  const idxEvento = HEADERS.indexOf('EVENT_URI');
  const idxEvUpd = HEADERS.indexOf('EVENT_UPDATED');
  const versionGuardada = {};
  existentes.forEach(function (f) { if (f[idxEvento]) versionGuardada[f[idxEvento]] = Number(f[idxEvUpd]) || 0; });
  const desdeRevisar = Date.now() - DIAS_REVISAR * 86400000;
  const hastaRevisar = Date.now() + 86400000;
  const hayQueConsultar = function (ev) {
    if (completo) return true;
    if (versionGuardada[ev.uri] !== Date.parse(ev.updated_at)) return true; // nuevo o cambió
    const t = Date.parse(ev.start_time);
    return t >= desdeRevisar && t <= hastaRevisar; // recientes: pueden tener no-show nuevo
  };
  let consultados = 0, salteados = 0;

  CUENTAS.forEach(function (cuenta) {
    const token = props.getProperty(cuenta.propToken);
    if (!token) {
      console.warn('Falta ' + cuenta.propToken + ' en Propiedades del script — cuenta salteada.');
      return;
    }
    const me = apiGet_('https://api.calendly.com/users/me', token).resource;
    const pros = resolverPerfiles_(token, me.current_organization, cuenta.pros || {});
    const controlSet = tiposControl_(token, me.current_organization, pros);
    const todos = listarEventos_(token, me);
    const eventos = todos.filter(hayQueConsultar);
    consultados += eventos.length;
    salteados += todos.length - eventos.length;
    const invitados = listarInvitados_(eventos, token);

    eventos.forEach(function (ev) {
      const prof = resolverProfesional_(ev, pros);
      const tipo = tipoEvento_(ev, prof, controlSet);
      const inicio = new Date(ev.start_time);
      (invitados[ev.uri] || []).forEach(function (inv) {
        const cancel = inv.cancellation || null;
        nuevas[inv.uri] = [
          cuenta.etiqueta,
          prof.nombre,
          prof.rol,
          ev.name || '',
          inv.name || '',
          inv.first_name || '',
          inv.last_name || '',
          inv.email || '',
          Utilities.formatDate(inicio, TZ, 'yyyy-MM-dd'),
          Utilities.formatDate(inicio, TZ, 'HH:mm'),
          inv.status === 'canceled' ? 'Cancelada' : 'Activa',
          inv.no_show ? 'SI' : '',
          inv.created_at ? Utilities.formatDate(new Date(inv.created_at), TZ, 'yyyy-MM-dd HH:mm') : '',
          cancel ? ((cancel.reason || 'Sin motivo') + ' (' + (cancel.canceled_by || '') + ')') : '',
          ev.uri,
          inv.uri,
          ahora,
          '', // ASISTIO — se preserva de lo existente en el merge
          '', // REPORTADO — ídem
          tipo, // TIPO — Sesión | Control
          Date.parse(ev.updated_at) || '', // EVENT_UPDATED
        ];
      });
    });
  });

  // Merge con lo ya registrado: se actualizan las filas re-sincronizadas y se
  // conserva todo lo demás (eventos sin cambios y lo histórico) → registro permanente.
  // Se vuelve a leer el registro (con el mismo lock que doPost): alguien pudo marcar
  // Asistió/Reportado mientras se consultaba Calendly.
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  let totalRegistro = 0;
  try {
  existentes = hoja.getLastRow() > 1
    ? hoja.getRange(2, 1, hoja.getLastRow() - 1, HEADERS.length).getValues()
    : [];
  const idxInvitee = HEADERS.indexOf('INVITEE_URI');
  const idxAsistio = HEADERS.indexOf('ASISTIO');
  const idxReportado = HEADERS.indexOf('REPORTADO');
  const mapa = {};
  existentes.forEach(function (fila) { if (fila[idxInvitee]) mapa[fila[idxInvitee]] = fila; });
  Object.keys(nuevas).forEach(function (k) {
    if (mapa[k]) { // preservar las marcas manuales de dirección al re-sincronizar
      nuevas[k][idxAsistio] = mapa[k][idxAsistio] || '';
      nuevas[k][idxReportado] = mapa[k][idxReportado] || '';
    }
    mapa[k] = nuevas[k];
  });

  const idxFecha = HEADERS.indexOf('FECHA');
  const idxHora = HEADERS.indexOf('HORA');
  const filas = Object.keys(mapa).map(function (k) { return mapa[k]; })
    .sort(function (a, b) {
      return String(b[idxFecha] + ' ' + b[idxHora]).localeCompare(String(a[idxFecha] + ' ' + a[idxHora]));
    });

  hoja.clearContents();
  hoja.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
  if (filas.length) hoja.getRange(2, 1, filas.length, HEADERS.length).setValues(filas);
  props.setProperty('ULTIMO_SYNC', ahora);
  invalidarCacheGet_();
  totalRegistro = filas.length;
  } finally {
    lock.releaseLock();
  }
  console.log('Sync OK — ' + consultados + ' eventos consultados, ' + salteados + ' sin cambios (salteados), ' +
    Object.keys(nuevas).length + ' agendas actualizadas, ' + totalRegistro + ' totales en registro.');
}

function obtenerHoja_() {
  const props = PropertiesService.getScriptProperties();
  let ss;
  const id = props.getProperty('SHEET_ID');
  if (id) {
    ss = SpreadsheetApp.openById(id);
  } else {
    ss = SpreadsheetApp.create(NOMBRE_PLANILLA);
    props.setProperty('SHEET_ID', ss.getId());
    ss.getSheets()[0].setName(NOMBRE_HOJA);
  }
  const hoja = ss.getSheetByName(NOMBRE_HOJA) || ss.insertSheet(NOMBRE_HOJA);
  // Si el registro es de una versión con menos columnas, se agregan las que faltan
  if (hoja.getMaxColumns() < HEADERS.length) {
    hoja.insertColumnsAfter(hoja.getMaxColumns(), HEADERS.length - hoja.getMaxColumns());
  }
  return hoja;
}

function instalarTrigger() {
  // Evitar duplicados si se corre más de una vez
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncAgendas') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncAgendas').timeBased().everyHours(1).create();
  console.log('Trigger horario instalado.');
}

// Si el registro fue creado con una versión anterior (menos columnas),
// actualiza la fila de encabezados sin tocar los datos.
function asegurarHeaders_(hoja) {
  const actuales = hoja.getRange(1, 1, 1, HEADERS.length).getValues()[0];
  if (HEADERS.some(function (h, i) { return actuales[i] !== h; })) {
    hoja.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
  }
}

/* ══════════════ WEB APP (JSON para el dashboard) ══════════════ */

// Marca manual de dirección: {inviteeUri, campo: 'ASISTIO'|'REPORTADO', valor: 'SI'|'NO'|''}
// ASISTIO es tri-estado: 'SI' asistió, 'NO' no asistió, '' sin auditar todavía.
function doPost(e) {
  const out = function (obj) {
    return ContentService.createTextOutput(JSON.stringify(obj))
      .setMimeType(ContentService.MimeType.JSON);
  };
  try {
    const body = JSON.parse((e.postData && e.postData.contents) || '{}');
    if (body.tipo === 'onb') return out(guardarOnb_(body));
    const campo = body.campo;
    const uri = String(body.inviteeUri || '');
    const valor = (body.valor === 'SI' || body.valor === 'NO') ? body.valor : '';
    if (campo !== 'ASISTIO' && campo !== 'REPORTADO') return out({ ok: false, error: 'Campo inválido.' });
    if (!uri) return out({ ok: false, error: 'Falta inviteeUri.' });

    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      const hoja = obtenerHoja_();
      asegurarHeaders_(hoja);
      const last = hoja.getLastRow();
      if (last < 2) return out({ ok: false, error: 'Registro vacío.' });
      const idxUri = HEADERS.indexOf('INVITEE_URI');
      const uris = hoja.getRange(2, idxUri + 1, last - 1, 1).getValues();
      for (let i = 0; i < uris.length; i++) {
        if (uris[i][0] === uri) {
          hoja.getRange(i + 2, HEADERS.indexOf(campo) + 1).setValue(valor);
          invalidarCacheGet_();
          return out({ ok: true, campo: campo, valor: valor });
        }
      }
      return out({ ok: false, error: 'Agenda no encontrada en el registro.' });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return out({ ok: false, error: String(err) });
  }
}

function doGet(e) {
  const out = function (obj) {
    return ContentService.createTextOutput(JSON.stringify(obj))
      .setMimeType(ContentService.MimeType.JSON);
  };
  const params = (e && e.parameter) || {};
  // ?v=2 → formato compacto (columnas una vez + filas como arrays) servido desde caché.
  // Sin parámetro → formato anterior, para no romper una versión vieja del dashboard.
  if (params.v === '2') {
    try {
      let agendas = cacheGetGrande_(CACHE_GET);
      const cacheado = !!agendas;
      if (!agendas) {
        agendas = JSON.stringify(agendasCompactas_());
        cachePutGrande_(CACHE_GET, agendas, 6 * 3600);
      }
      // ONB se lee aparte (hoja chica, cambia seguido) y se arma el JSON a mano
      // para no volver a parsear el bloque grande cacheado.
      const texto = '{"ok":true,"cached":' + cacheado + ',"onb":' + JSON.stringify(leerOnb_()) + ',"agendas":' + agendas + '}';
      return ContentService.createTextOutput(texto).setMimeType(ContentService.MimeType.JSON);
    } catch (err) {
      return out({ ok: false, error: String(err) });
    }
  }
  try {
    const hoja = obtenerHoja_();
    asegurarHeaders_(hoja);
    const props = PropertiesService.getScriptProperties();
    if (hoja.getLastRow() < 2) return out({ ok: true, rows: [], updated: props.getProperty('ULTIMO_SYNC') || '' });
    const valores = hoja.getRange(1, 1, hoja.getLastRow(), HEADERS.length).getDisplayValues();
    const headers = valores[0];
    const rows = valores.slice(1).map(function (v) {
      const obj = {};
      headers.forEach(function (h, i) { if (h) obj[h] = v[i]; });
      return obj;
    });
    return out({ ok: true, rows: rows, onb: leerOnb_(), updated: props.getProperty('ULTIMO_SYNC') || '' });
  } catch (err) {
    return out({ ok: false, error: String(err) });
  }
}

// {cols:[...], data:[[...],...], updated} sin las columnas internas del sync.
function agendasCompactas_() {
  const hoja = obtenerHoja_();
  asegurarHeaders_(hoja);
  const updated = PropertiesService.getScriptProperties().getProperty('ULTIMO_SYNC') || '';
  const idx = [];
  HEADERS.forEach(function (h, i) { if (COLUMNAS_INTERNAS.indexOf(h) === -1) idx.push(i); });
  const cols = idx.map(function (i) { return HEADERS[i]; });
  if (hoja.getLastRow() < 2) return { cols: cols, data: [], updated: updated };
  const valores = hoja.getRange(2, 1, hoja.getLastRow() - 1, HEADERS.length).getDisplayValues();
  const data = valores.map(function (v) { return idx.map(function (i) { return v[i]; }); });
  return { cols: cols, data: data, updated: updated };
}

// CacheService admite ~100 KB por valor: el JSON grande se guarda partido en trozos.
const TROZO = 45000; // caracteres (con margen por tildes que ocupan 2 bytes)
function cachePutGrande_(clave, texto, segundos) {
  const n = Math.ceil(texto.length / TROZO);
  const obj = {};
  for (let i = 0; i < n; i++) obj[clave + '_' + i] = texto.substr(i * TROZO, TROZO);
  try {
    const cache = CacheService.getScriptCache();
    cache.putAll(obj, segundos);
    cache.put(clave + '_n', String(n), segundos); // al final: marca que el set está completo
  } catch (err) {
    console.warn('No se pudo cachear la respuesta: ' + err);
  }
}
function cacheGetGrande_(clave) {
  const cache = CacheService.getScriptCache();
  const n = parseInt(cache.get(clave + '_n'), 10);
  if (!n) return null;
  const claves = [];
  for (let i = 0; i < n; i++) claves.push(clave + '_' + i);
  const trozos = cache.getAll(claves);
  if (Object.keys(trozos).length !== n) return null; // se perdió algún trozo → reconstruir
  return claves.map(function (k) { return trozos[k]; }).join('');
}
function invalidarCacheGet_() {
  CacheService.getScriptCache().remove(CACHE_GET + '_n');
}

/* ══════════════ PACIENTES ONB (marcas manuales) ══════════════ */

function hojaOnb_() {
  const ss = obtenerHoja_().getParent();
  let hoja = ss.getSheetByName(NOMBRE_HOJA_ONB);
  if (!hoja) {
    hoja = ss.insertSheet(NOMBRE_HOJA_ONB);
    hoja.getRange(1, 1, 1, HEADERS_ONB.length).setValues([HEADERS_ONB]);
    hoja.setFrozenRows(1);
  }
  return hoja;
}

// Devuelve [{INVITEE_URI, EQUIPO, ESTUDIOS, ...}]. Nunca rompe el doGet de agendas.
function leerOnb_() {
  try {
    const hoja = hojaOnb_();
    if (hoja.getLastRow() < 2) return [];
    const valores = hoja.getRange(1, 1, hoja.getLastRow(), HEADERS_ONB.length).getDisplayValues();
    return valores.slice(1).filter(function (v) { return v[0]; }).map(function (v) {
      const obj = {};
      HEADERS_ONB.forEach(function (h, i) { obj[h] = v[i]; });
      return obj;
    });
  } catch (err) {
    console.warn('No se pudo leer ' + NOMBRE_HOJA_ONB + ': ' + err);
    return [];
  }
}

// {tipo:'onb', inviteeUri, campo:'EQUIPO'|'ESTUDIOS', valor, paciente, email, fecha}
function guardarOnb_(body) {
  const campo = body.campo;
  const uri = String(body.inviteeUri || '');
  if (!VALORES_ONB[campo]) return { ok: false, error: 'Campo inválido.' };
  if (VALORES_ONB[campo].indexOf(body.valor) === -1) return { ok: false, error: 'Valor inválido para ' + campo + '.' };
  if (!uri) return { ok: false, error: 'Falta inviteeUri.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const hoja = hojaOnb_();
    const ahora = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');
    const col = HEADERS_ONB.indexOf(campo) + 1;
    const last = hoja.getLastRow();
    if (last >= 2) {
      const uris = hoja.getRange(2, 1, last - 1, 1).getValues();
      for (let i = 0; i < uris.length; i++) {
        if (uris[i][0] === uri) {
          hoja.getRange(i + 2, col).setValue(body.valor);
          hoja.getRange(i + 2, HEADERS_ONB.indexOf('ACTUALIZADO') + 1).setValue(ahora);
          return { ok: true, campo: campo, valor: body.valor };
        }
      }
    }
    const fila = HEADERS_ONB.map(function () { return ''; });
    fila[0] = uri;
    fila[HEADERS_ONB.indexOf('PACIENTE')] = String(body.paciente || '');
    fila[HEADERS_ONB.indexOf('EMAIL')] = String(body.email || '');
    fila[HEADERS_ONB.indexOf('FECHA ONB')] = String(body.fecha || '');
    fila[col - 1] = body.valor;
    fila[HEADERS_ONB.indexOf('ACTUALIZADO')] = ahora;
    hoja.appendRow(fila);
    return { ok: true, campo: campo, valor: body.valor };
  } finally {
    lock.releaseLock();
  }
}
