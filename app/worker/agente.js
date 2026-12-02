// API y servidor MCP remoto para agentes de IA en Cloudflare (/api/mcp y /api/agente/*).
// Reutiliza la lógica y validaciones reales de datos.js, finanzas.js, lotes.js y creditos.js.
import { ErrorApi, falla, json, sha256, iguales, fechaSql, diaHonduras, hayExistencias, TIPOS_STOCK } from './util.js';
import {
  guardarFotoBytes, subirFoto, soltarFoto, crearCategoria, cambiarCategoria, borrarCategoria,
  crearProducto, cambiarProducto, ordenar, purgarCache,
} from './datos.js';
import * as V from './validacion.js';
import { crearMovimiento, anularMovimiento, resumen, contadorStock } from './finanzas.js';
import { crearGasto, anularGasto, listarCreditos, abonar, anularAbono } from './creditos.js';
import { listarLotes, verLote, crearLote, cambiarLote, borrarLote, aplicarSugeridos, recalcularLote } from './lotes.js';
import { sitio } from './correo.js';

const SESION_AGENTE = { id: 'agente', correo: 'agente@alexashop.cc', nombre: 'Agente IA', rol: 'admin' };
const MAX_JSON_AGENTE = 4 * 1024 * 1024;
const MAX_FOTO_BYTES = 2 * 1024 * 1024;
const TABLAS_PROTEGIDAS = /\b(usuarios|sesiones|codigos|retos|passkeys|intentos)\b/i;
const TABLAS_RESPALDO = [
  'categorias', 'productos', 'lotes', 'movimientos', 'gastos',
  'creditos', 'abonos', 'pasos', 'regalo_config', 'opciones', 'ajustes', 'publicaciones',
];
const CORS_MCP = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version',
};

// --- autenticación y lectura segura ---------------------------------------------------------
async function exigirAgente(req, env) {
  const esperado = String(env.AGENTE_TOKEN ?? '');
  if (esperado.length < 32) falla(503, 'El acceso de agente no está configurado.');
  const auth = req.headers.get('Authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  const ok = m ? iguales(await sha256(m[1].trim()), await sha256(esperado)) : false;
  if (!ok) {
    if (env.LIMITE_AUTH && env.DEV !== '1') {
      const ip = req.headers.get('CF-Connecting-IP') || 'sin-ip';
      const { success } = await env.LIMITE_AUTH.limit({ key: `agente:${ip}` });
      if (!success) falla(429, 'Demasiados intentos seguidos. Espera un minuto y vuelve a probar.');
    }
    falla(401, 'Clave de agente no válida.');
  }
}

async function leerJsonAgente(req) {
  const texto = await req.text();
  if (texto.length > MAX_JSON_AGENTE) falla(413, 'Demasiados datos.');
  if (!texto.trim()) falla(400, 'Cuerpo JSON vacío.');
  try {
    return JSON.parse(texto);
  } catch {
    falla(400, 'JSON no válido.');
  }
}

async function leerResp(promesa) {
  const r = await promesa;
  const datos = await r.json().catch(() => ({}));
  if (!r.ok && datos?.error) falla(r.status, datos.error);
  return datos;
}

const baseSitio = (env) => {
  try { return sitio(env); } catch { return ''; }
};

function decodificarBase64(b64) {
  const limpio = String(b64 ?? '').replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '').replace(/\s+/g, '');
  if (!limpio) falla(400, 'Imagen base64 vacía.');
  let bin;
  try { bin = atob(limpio); } catch { falla(400, 'Cadena base64 no válida.'); }
  if (bin.length > MAX_FOTO_BYTES) falla(400, 'La foto pesa demasiado (máximo 2 MB después de reducirla).');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function descargarImagenRemota(urlStr) {
  let u;
  try { u = new URL(String(urlStr ?? '')); } catch { falla(400, 'URL de imagen no válida.'); }
  if (u.protocol !== 'https:' || u.username || u.password) falla(400, 'Solo se permiten URLs HTTPS públicas.');
  const host = u.hostname.toLowerCase();
  if (
    host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')
    || /^(\[::1\]|0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(host)
    || /^[0-9.]+$/.test(host) || host.includes(':')
  ) {
    falla(400, 'Host de imagen no permitido.');
  }
  const resp = await fetch(u.toString(), { redirect: 'error' });
  if (!resp.ok) falla(400, `No se pudo descargar la imagen remota (HTTP ${resp.status}).`);
  const len = Number(resp.headers.get('content-length') || 0);
  if (len > MAX_FOTO_BYTES) falla(400, 'La foto remota pesa más de 2 MB.');
  const bytes = new Uint8Array(await resp.arrayBuffer());
  if (bytes.byteLength > MAX_FOTO_BYTES) falla(400, 'La foto remota pesa más de 2 MB.');
  return bytes;
}

async function subirFotoDesdeArgs(args, env) {
  let b1200, b600;
  if (args.base64_1200 && args.base64_600) {
    b1200 = decodificarBase64(args.base64_1200);
    b600 = decodificarBase64(args.base64_600);
  } else if (args.imagen_base64) {
    b1200 = decodificarBase64(args.imagen_base64);
    b600 = b1200;
  } else if (args.imagen_remota_url) {
    b1200 = await descargarImagenRemota(args.imagen_remota_url);
    b600 = b1200;
  } else {
    falla(400, 'Envía base64_1200 + base64_600, imagen_base64 o imagen_remota_url (o ruta_imagen usando el puente MCP local).');
  }
  const res = await guardarFotoBytes(env, b1200, b600);
  const base = baseSitio(env);
  return { ...res, url_publica: base ? base + res.url : res.url };
}

async function guardarRespaldoR2(env, prefijo = 'agente') {
  const datos = {};
  const conteos = {};
  for (const t of TABLAS_RESPALDO) {
    const { results } = await env.BD.prepare(`SELECT * FROM ${t}`).all();
    datos[t] = results;
    conteos[t] = results.length;
  }
  const sello = new Date().toISOString().replace(/[:.]/g, '-');
  const clave = `respaldos/${prefijo}-${diaHonduras()}-${sello}.json`;
  await env.FOTOS.put(clave, JSON.stringify({ fecha: fechaSql(), tablas: conteos, datos }), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });
  return { clave_r2: clave, conteos };
}

// --- validación de SQL ---------------------------------------------------------------------
function limpiarCadenasSql(sql) {
  return String(sql ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n\r]*/g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''")
    .trim();
}

function validarSqlLectura(sql) {
  const sinComentarios = String(sql ?? '').replace(/^\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n\r]*\s*)*/, '').trim();
  const limpio = limpiarCadenasSql(sinComentarios).replace(/;\s*$/, '');
  if (!limpio) falla(400, 'Escribe una consulta SQL.');
  if (limpio.includes(';')) falla(400, 'Solo se permite una consulta por llamada.');
  if (!/^(SELECT|WITH|EXPLAIN)\b/i.test(limpio)) falla(400, 'bd_consultar solo admite SELECT, WITH o EXPLAIN. Usa bd_ejecutar para modificar datos.');
  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE|CREATE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX)\b/i.test(limpio)) {
    falla(400, 'Consulta de solo lectura no válida.');
  }
  if (TABLAS_PROTEGIDAS.test(limpio)) falla(403, 'Las tablas de acceso y sesiones están protegidas.');
  return sinComentarios.replace(/;\s*$/, '');
}

function validarSqlEscritura(sql, permitirEsquema = false) {
  const sinComentarios = String(sql ?? '').replace(/^\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n\r]*\s*)*/, '').trim();
  const limpio = limpiarCadenasSql(sinComentarios).replace(/;\s*$/, '');
  if (!limpio) falla(400, 'Escribe una sentencia SQL.');
  if (limpio.includes(';')) falla(400, 'Envía cada sentencia por separado en `sentencias`.');
  if (/\b(ATTACH|DETACH)\b/i.test(limpio)) falla(403, 'ATTACH/DETACH no está permitido.');
  if (!permitirEsquema && /\b(DROP|ALTER|CREATE)\b/i.test(limpio)) {
    falla(400, 'Cambios de esquema (CREATE/ALTER/DROP) requieren `permitir_esquema: true`.');
  }
  if (TABLAS_PROTEGIDAS.test(limpio)) falla(403, 'Las tablas de acceso y sesiones no se pueden modificar desde el agente.');
  return sinComentarios.replace(/;\s*$/, '');
}

// --- implementaciones de herramientas ------------------------------------------------------
async function toolEstadoTienda(env) {
  const [cats, conteoProds, pap, aj] = await env.BD.batch([
    env.BD.prepare('SELECT id, nombre, padre_id, orden, activa FROM categorias ORDER BY orden, nombre'),
    env.BD.prepare(`SELECT categoria_id, tipo_stock, count(*) AS total, coalesce(sum(visible), 0) AS visibles
      FROM productos WHERE borrado_en IS NULL GROUP BY categoria_id, tipo_stock`),
    env.BD.prepare('SELECT count(*) AS n FROM productos WHERE borrado_en IS NOT NULL'),
    env.BD.prepare('SELECT * FROM ajustes WHERE id = 1'),
  ]);
  const ajustes = aj.results[0] || {};
  const lotesRes = await leerResp(listarLotes(env));
  const contador = await contadorStock(env);
  const porCat = new Map();
  for (const r of conteoProds.results) {
    if (!porCat.has(r.categoria_id)) porCat.set(r.categoria_id, { total: 0, visibles: 0, por_stock: {} });
    const entry = porCat.get(r.categoria_id);
    entry.total += r.total;
    entry.visibles += r.visibles;
    entry.por_stock[r.tipo_stock] = r.total;
  }
  return {
    sitio: baseSitio(env),
    local2_publico_en_tienda: ajustes.mostrar_local2 === 1,
    credito_pct: ajustes.credito_pct ?? 20,
    asesoras: [
      { nombre: ajustes.asesora1_nombre, whatsapp: ajustes.asesora1_whatsapp },
      { nombre: ajustes.asesora2_nombre, whatsapp: ajustes.asesora2_whatsapp },
    ].filter((x) => x.whatsapp),
    categorias: cats.results.map((c) => ({
      id: c.id,
      nombre: c.nombre,
      padre_id: c.padre_id,
      activa: !!c.activa,
      orden: c.orden,
      ...(porCat.get(c.id) || { total: 0, visibles: 0, por_stock: {} }),
    })),
    papelera_total: pap.results[0]?.n ?? 0,
    contador_stock: contador,
    lotes: lotesRes.lotes,
  };
}

async function toolBuscarProductos(args, env) {
  const where = [];
  const params = [];
  if (args.en_papelera) where.push('p.borrado_en IS NOT NULL');
  else where.push('p.borrado_en IS NULL');

  if (args.texto) {
    const q = `%${String(args.texto).trim().toLowerCase()}%`;
    where.push('(lower(p.id) LIKE ? OR lower(p.nombre) LIKE ? OR lower(p.descripcion) LIKE ? OR lower(p.talla) LIKE ?)');
    params.push(q, q, q, q);
  }
  if (args.categoria_id) { where.push('p.categoria_id = ?'); params.push(String(args.categoria_id)); }
  if (args.tipo_stock) { where.push('p.tipo_stock = ?'); params.push(String(args.tipo_stock)); }
  if (args.talla) { where.push('lower(p.talla) LIKE ?'); params.push(`%${String(args.talla).trim().toLowerCase()}%`); }
  if (typeof args.visible === 'boolean') { where.push('p.visible = ?'); params.push(args.visible ? 1 : 0); }
  if (typeof args.disponible === 'boolean') { where.push('p.disponible = ?'); params.push(args.disponible ? 1 : 0); }
  if (args.sin_foto === true) where.push("(p.imagen_url IS NULL OR p.imagen_url = '')");
  if (args.lote_id !== undefined && args.lote_id !== null) { where.push('p.lote_id = ?'); params.push(Number(args.lote_id)); }
  if (args.precio_min !== undefined && args.precio_min !== null) { where.push('p.precio >= ?'); params.push(Number(args.precio_min)); }
  if (args.precio_max !== undefined && args.precio_max !== null) { where.push('p.precio <= ?'); params.push(Number(args.precio_max)); }

  const limite = Math.max(1, Math.min(500, Number(args.limite) || 100));
  const [resProds, aj] = await Promise.all([
    env.BD.prepare(`SELECT p.*, c.nombre AS categoria_nombre, c.activa AS categoria_activa, pa.activa AS padre_activa
      FROM productos p LEFT JOIN categorias c ON c.id = p.categoria_id LEFT JOIN categorias pa ON pa.id = c.padre_id
      WHERE ${where.join(' AND ')} ORDER BY p.orden, p.nombre LIMIT ?`).bind(...params, limite).all(),
    env.BD.prepare('SELECT mostrar_local2 FROM ajustes WHERE id = 1').first(),
  ]);
  const local2Publico = aj?.mostrar_local2 === 1;
  const base = baseSitio(env);
  const productos = resProds.results.map((p) => {
    const catOk = p.categoria_activa === 1 && (p.padre_activa === null || p.padre_activa === 1);
    const enTienda = !p.borrado_en && p.visible === 1 && hayExistencias(p) && catOk && (p.tipo_stock !== 'local2' || local2Publico);
    return {
      ...p,
      visible: !!p.visible,
      disponible: !!p.disponible,
      cotizar: !!p.cotizar,
      en_tienda_ahora: enTienda,
      ficha_url: `${base}/producto/${encodeURIComponent(p.id)}`,
    };
  });
  return { total: productos.length, local2_publico_en_tienda: local2Publico, productos };
}

function normalizarProductoEntrada(item) {
  const d = { ...item };
  delete d.base64_1200;
  delete d.base64_600;
  delete d.imagen_base64;
  delete d.imagen_remota_url;
  delete d.ruta_imagen;
  delete d.quitar_fondo_blanco;
  d.tipo_stock = d.tipo_stock ?? 'local2';
  d.visible = d.visible ?? 1;
  d.disponible = d.disponible ?? 1;
  return d;
}

async function toolCrearProductosLote(args, env) {
  const lista = args?.productos;
  if (!Array.isArray(lista) || !lista.length || lista.length > 100) {
    falla(400, 'Envía entre 1 y 100 productos en `productos`.');
  }

  // Prevalidación antes de escribir nada o subir fotos: evita cargas a medias si falta un campo o categoría.
  const catIds = new Set();
  const loteIds = new Set();
  const payloads = lista.map((item) => {
    const payload = normalizarProductoEntrada(item);
    V.producto(payload, true);
    catIds.add(payload.categoria_id);
    if (payload.lote_id) {
      if (payload.tipo_stock !== 'local2') falla(400, 'Los productos de un lote deben ser «Stock local 2».');
      loteIds.add(payload.lote_id);
    }
    return { raw: item, payload };
  });

  for (const cId of catIds) {
    if (!(await env.BD.prepare('SELECT 1 FROM categorias WHERE id = ?').bind(cId).first())) {
      falla(400, `La categoría «${cId}» no existe. Consulta estado_tienda o créala primero.`);
    }
  }
  for (const lId of loteIds) {
    if (!(await env.BD.prepare('SELECT 1 FROM lotes WHERE id = ?').bind(lId).first())) {
      falla(400, `El lote ${lId} no existe.`);
    }
  }

  const base = baseSitio(env);
  const creados = [];
  for (const { raw, payload } of payloads) {
    if (!payload.imagen_url && (raw.base64_1200 || raw.imagen_base64 || raw.imagen_remota_url)) {
      const subida = await subirFotoDesdeArgs(raw, env);
      payload.imagen_url = subida.url;
    }
    const { id } = await leerResp(crearProducto(env, payload));
    creados.push({
      id,
      nombre: payload.nombre,
      categoria_id: payload.categoria_id,
      precio: payload.cotizar ? null : payload.precio,
      talla: payload.talla ?? '',
      tipo_stock: payload.tipo_stock,
      imagen_url: payload.imagen_url ?? null,
      ficha_url: `${base}/producto/${encodeURIComponent(id)}`,
    });
  }
  await purgarCache();

  const aj = await env.BD.prepare('SELECT mostrar_local2 FROM ajustes WHERE id = 1').first();
  const local2Publico = aj?.mostrar_local2 === 1;
  const tieneLocal2 = creados.some((p) => p.tipo_stock === 'local2');
  return {
    total: creados.length,
    creados,
    local2_publico_en_tienda: local2Publico,
    nota_visibilidad: tieneLocal2 && !local2Publico
      ? 'Guardados en Stock local 2 (actualmente privado). Usa gestionar_lotes_y_visibilidad con accion="publicar_local2" y publicar=true para mostrarlos en la tienda.'
      : 'Visibles en la tienda pública (caché purgada).',
  };
}

async function toolActualizarProductosLote(args, env) {
  const actualizados = [];
  if (Array.isArray(args.actualizaciones) && args.actualizaciones.length) {
    if (args.actualizaciones.length > 200) falla(400, 'Máximo 200 actualizaciones por llamada.');
    for (const item of args.actualizaciones) {
      const id = String(item?.id ?? '').trim();
      if (!id) falla(400, 'Cada elemento de `actualizaciones` requiere `id`.');
      const cambios = { ...item };
      delete cambios.id;
      delete cambios.base64_1200;
      delete cambios.base64_600;
      delete cambios.imagen_base64;
      delete cambios.imagen_remota_url;
      delete cambios.ruta_imagen;
      delete cambios.quitar_fondo_blanco;
      if (!cambios.imagen_url && (item.base64_1200 || item.imagen_base64 || item.imagen_remota_url)) {
        cambios.imagen_url = (await subirFotoDesdeArgs(item, env)).url;
      }
      await leerResp(cambiarProducto(env, id, cambios));
      actualizados.push(id);
    }
    await purgarCache();
    return { total: actualizados.length, actualizados };
  }

  // Modo filtro / lista de IDs
  const enPapelera = args.accion === 'restaurar' || args.accion === 'eliminar_definitivo';
  const where = [enPapelera ? 'borrado_en IS NOT NULL' : 'borrado_en IS NULL'];
  const params = [];
  if (Array.isArray(args.ids) && args.ids.length) {
    const idsLimpios = args.ids.map((x) => String(x).trim()).filter(Boolean);
    if (!idsLimpios.length) falla(400, 'Lista `ids` vacía.');
    where.push(`id IN (${idsLimpios.map(() => '?').join(',')})`);
    params.push(...idsLimpios);
  }
  const f = args.filtro || {};
  if (f.categoria_id) { where.push('categoria_id = ?'); params.push(String(f.categoria_id)); }
  if (f.tipo_stock) { where.push('tipo_stock = ?'); params.push(String(f.tipo_stock)); }
  if (f.lote_id !== undefined && f.lote_id !== null) { where.push('lote_id = ?'); params.push(Number(f.lote_id)); }
  if (params.length === 0) falla(400, 'Indica `actualizaciones`, `ids` o al menos un criterio en `filtro`.');

  const { results: objetivos } = await env.BD.prepare(`SELECT id, precio, cotizar, imagen_url, lote_id FROM productos WHERE ${where.join(' AND ')}`).bind(...params).all();
  if (!objetivos.length) return { total: 0, actualizados: [], mensaje: 'Ningún producto coincidió con el criterio.' };

  if (args.accion === 'papelera') {
    const ahora = fechaSql();
    const lotes = new Set();
    for (const p of objetivos) {
      await env.BD.prepare('UPDATE productos SET borrado_en = ? WHERE id = ?').bind(ahora, p.id).run();
      if (p.lote_id) lotes.add(p.lote_id);
      actualizados.push(p.id);
    }
    for (const l of lotes) await recalcularLote(env, l);
  } else if (args.accion === 'restaurar') {
    const lotes = new Set();
    for (const p of objetivos) {
      await env.BD.prepare('UPDATE productos SET borrado_en = NULL WHERE id = ?').bind(p.id).run();
      if (p.lote_id) lotes.add(p.lote_id);
      actualizados.push(p.id);
    }
    for (const l of lotes) await recalcularLote(env, l);
  } else if (args.accion === 'eliminar_definitivo') {
    for (const p of objetivos) {
      await env.BD.prepare('DELETE FROM productos WHERE id = ? AND borrado_en IS NOT NULL').bind(p.id).run();
      await soltarFoto(env, p.imagen_url);
      actualizados.push(p.id);
    }
  } else {
    const c = { ...(args.cambios || {}) };
    const ajusteFijo = c.ajuste_precio_fijo !== undefined ? Number(c.ajuste_precio_fijo) : null;
    const ajustePct = c.ajuste_precio_pct !== undefined ? Number(c.ajuste_precio_pct) : null;
    delete c.ajuste_precio_fijo;
    delete c.ajuste_precio_pct;
    if ((ajusteFijo !== null && !Number.isFinite(ajusteFijo)) || (ajustePct !== null && !Number.isFinite(ajustePct))) {
      falla(400, 'Ajuste de precio no válido.');
    }
    for (const p of objetivos) {
      const cambiosItem = { ...c };
      if (!('precio' in cambiosItem) && !p.cotizar && p.precio !== null) {
        let nuevo = p.precio;
        if (ajustePct !== null) nuevo = nuevo * (1 + ajustePct / 100);
        if (ajusteFijo !== null) nuevo = nuevo + ajusteFijo;
        if (ajustePct !== null || ajusteFijo !== null) {
          cambiosItem.precio = Math.max(0, Math.round(nuevo * 100) / 100);
        }
      }
      if (Object.keys(cambiosItem).length) {
        await leerResp(cambiarProducto(env, p.id, cambiosItem));
        actualizados.push(p.id);
      }
    }
  }
  await purgarCache();
  return { total: actualizados.length, actualizados };
}

async function toolGestionarCategorias(args, env) {
  let out;
  switch (args.accion) {
    case 'listar': {
      const { results } = await env.BD.prepare('SELECT * FROM categorias ORDER BY orden, nombre').all();
      return { categorias: results.map((c) => ({ ...c, activa: !!c.activa })) };
    }
    case 'crear':
      out = await leerResp(crearCategoria(env, args));
      break;
    case 'editar':
      if (!args.id) falla(400, 'Indica el `id` de la categoría.');
      out = await leerResp(cambiarCategoria(env, String(args.id), args));
      break;
    case 'borrar':
      if (!args.id) falla(400, 'Indica el `id` de la categoría.');
      out = await leerResp(borrarCategoria(env, String(args.id)));
      break;
    case 'ordenar':
      out = await leerResp(ordenar(env, { tabla: 'categorias', ids: args.ids }));
      break;
    default:
      falla(400, 'Acción de categoría no válida.');
  }
  await purgarCache();
  return out;
}

async function toolGestionarLotes(args, env) {
  switch (args.accion) {
    case 'listar':
      return leerResp(listarLotes(env));
    case 'ver':
      if (!args.id) falla(400, 'Indica el `id` del lote.');
      return leerResp(verLote(env, args.id));
    case 'crear':
      return leerResp(crearLote(env, args));
    case 'editar':
      if (!args.id) falla(400, 'Indica el `id` del lote.');
      { const r = await leerResp(cambiarLote(env, args.id, args)); await purgarCache(); return r; }
    case 'borrar':
      if (!args.id) falla(400, 'Indica el `id` del lote.');
      { const r = await leerResp(borrarLote(env, args.id)); await purgarCache(); return r; }
    case 'aplicar_sugeridos':
      if (!args.id) falla(400, 'Indica el `id` del lote.');
      { const r = await leerResp(aplicarSugeridos(env, args.id, args.modo || 'faltantes')); await purgarCache(); return r; }
    case 'publicar_local2': {
      const val = args.publicar === true || args.publicar === 1 || args.publicar === '1' ? 1 : 0;
      await env.BD.prepare('UPDATE ajustes SET mostrar_local2 = ? WHERE id = 1').bind(val).run();
      await purgarCache();
      return { ok: true, local2_publico_en_tienda: val === 1 };
    }
    default:
      falla(400, 'Acción de lotes no válida.');
  }
}

async function toolFinanzas(args, env, ctx) {
  let out;
  switch (args.operacion) {
    case 'resumen':
      return leerResp(resumen(env));
    case 'creditos':
      return leerResp(listarCreditos(env, Boolean(args.todos)));
    case 'venta':
    case 'compra':
      out = await leerResp(crearMovimiento(env, { ...args, tipo: args.operacion }, SESION_AGENTE, ctx));
      await purgarCache();
      return out;
    case 'anular_movimiento':
      out = await leerResp(anularMovimiento(env, args.id));
      await purgarCache();
      return out;
    case 'gasto':
      return leerResp(crearGasto(env, args, SESION_AGENTE));
    case 'anular_gasto':
      return leerResp(anularGasto(env, args.id));
    case 'abono':
      return leerResp(abonar(env, args.credito_id ?? args.id, args, SESION_AGENTE, ctx));
    case 'anular_abono':
      return leerResp(anularAbono(env, args.id));
    default:
      falla(400, 'Operación financiera no válida.');
  }
}

async function toolBdEsquema(env) {
  const { results } = await env.BD.prepare(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type DESC, name"
  ).all();
  const tablas = [];
  const indices = [];
  for (const r of results) {
    if (r.type === 'table') {
      const protegida = TABLAS_PROTEGIDAS.test(r.name);
      let filas = null;
      if (!protegida) {
        filas = (await env.BD.prepare(`SELECT count(*) AS n FROM "${r.name.replace(/"/g, '""')}"`).first())?.n ?? 0;
      }
      tablas.push({ nombre: r.name, protegida, filas, sql: r.sql });
    } else {
      indices.push({ nombre: r.name, tabla: r.tbl_name, sql: r.sql });
    }
  }
  return { tablas, indices };
}

async function toolBdConsultar(args, env) {
  const sql = validarSqlLectura(args.sql);
  const params = Array.isArray(args.params) ? args.params : [];
  const { results, meta } = await env.BD.prepare(sql).bind(...params).all();
  return { total: results.length, filas: results, meta };
}

async function toolBdEjecutar(args, env) {
  const permitirEsquema = args.permitir_esquema === true;
  const lista = Array.isArray(args.sentencias)
    ? args.sentencias
    : [{ sql: args.sql, params: args.params }];
  if (!lista.length || lista.length > 50) falla(400, 'Envía entre 1 y 50 sentencias SQL.');

  const stmts = lista.map((s) => {
    const sql = validarSqlEscritura(s?.sql, permitirEsquema);
    const params = Array.isArray(s?.params) ? s.params : [];
    return env.BD.prepare(sql).bind(...params);
  });

  const respaldo = args.respaldo_previo === false ? null : await guardarRespaldoR2(env, 'antes-sql');
  const res = stmts.length === 1 ? [await stmts[0].run()] : await env.BD.batch(stmts);
  await purgarCache();
  return {
    resultados: res.map((r) => ({ changes: r.meta?.changes ?? 0, last_row_id: r.meta?.last_row_id ?? null })),
    respaldo_r2: respaldo?.clave_r2 ?? null,
  };
}

// --- definición de herramientas MCP -------------------------------------------------------
export const HERRAMIENTAS = [
  {
    name: 'estado_tienda',
    description: 'Devuelve el estado completo de AlexaShop: categorías existentes y sus IDs (ej. GORRAS, PERFUMES, ROPA, CALZADO), conteos de productos, estado de visibilidad de Stock local 2, lotes activos y resumen del contador de inventario.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'buscar_productos',
    description: 'Busca y filtra productos de D1 por texto, categoría, tipo_stock, talla, rango de precio, si no tienen foto, lote o si están en la papelera.',
    inputSchema: {
      type: 'object',
      properties: {
        texto: { type: 'string', description: 'Texto a buscar en ID, nombre, descripción o talla.' },
        categoria_id: { type: 'string', description: 'ID corto de categoría (ej. GORRAS, HP, RPM).' },
        tipo_stock: { type: 'string', enum: Object.keys(TIPOS_STOCK) },
        talla: { type: 'string' },
        visible: { type: 'boolean' },
        disponible: { type: 'boolean' },
        en_papelera: { type: 'boolean', description: 'Por defecto false (solo activos).' },
        sin_foto: { type: 'boolean' },
        lote_id: { type: 'integer' },
        precio_min: { type: 'number' },
        precio_max: { type: 'number' },
        limite: { type: 'integer', description: 'Máximo 500, por defecto 100.' },
      },
    },
  },
  {
    name: 'subir_foto',
    description: 'Sube una foto de producto al bucket R2 de Cloudflare (alexashop-fotos) y devuelve su ruta /fotos/productos/... lista para usar en crear_productos_lote o actualizar_productos_lote.',
    inputSchema: {
      type: 'object',
      properties: {
        base64_1200: { type: 'string', description: 'Imagen 1200px en base64 (WebP/JPEG/PNG).' },
        base64_600: { type: 'string', description: 'Miniatura 600px en base64 (mismo formato que 1200).' },
        imagen_base64: { type: 'string', description: 'Imagen única en base64 (<= 2 MB) si no envías pares 1200/600.' },
        imagen_remota_url: { type: 'string', description: 'URL HTTPS pública de una imagen (<= 2 MB).' },
      },
    },
  },
  {
    name: 'crear_productos_lote',
    description: 'Crea de 1 a 100 productos en D1 en una sola operación, generando referencias correlativas (ej. GORRAS-01, GORRAS-02...), extrayendo tallas si aplica, recalculando lotes y purgando la caché. Por defecto usa tipo_stock="local2", visible=1, disponible=1.',
    inputSchema: {
      type: 'object',
      required: ['productos'],
      properties: {
        productos: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: {
            type: 'object',
            required: ['nombre', 'categoria_id'],
            properties: {
              id: { type: 'string', description: 'Referencia manual opcional. Si se omite, se genera automática.' },
              nombre: { type: 'string', description: 'Nombre comercial del producto (1-120 caracteres).' },
              categoria_id: { type: 'string', description: 'ID de categoría existente (ej. GORRAS).' },
              precio: { type: 'number', description: 'Precio de venta en lempiras (requerido salvo cotizar=true).' },
              cotizar: { type: 'boolean' },
              descripcion: { type: 'string', description: 'Descripción comercial (<= 1200 caracteres).' },
              talla: { type: 'string', description: 'Talla o medida (ej. "Ajustable", "S · M · L", "42"). Máx. 20 chars.' },
              imagen_url: { type: 'string', description: 'Ruta /fotos/productos/... devuelta por subir_foto.' },
              imagen_base64: { type: 'string' },
              imagen_remota_url: { type: 'string' },
              cantidad: { type: 'integer', description: 'Existencias numéricas opcionales.' },
              costo: { type: 'number' },
              tipo_stock: { type: 'string', enum: Object.keys(TIPOS_STOCK), description: 'Por defecto "local2".' },
              lote_id: { type: 'integer' },
              referencia: { type: 'number', description: 'Precio de etiqueta para reparto proporcional en lote.' },
              lote_cantidad: { type: 'integer' },
              visible: { type: 'boolean', description: 'Por defecto true.' },
              disponible: { type: 'boolean', description: 'Por defecto true.' },
              orden: { type: 'integer' },
            },
          },
        },
      },
    },
  },
  {
    name: 'actualizar_productos_lote',
    description: 'Edita productos de forma individual o masiva: cambiar precios (fijo, aumento/descuento en L o %), talla, descripción, foto, visibilidad, disponibilidad, papelera o eliminación definitiva.',
    inputSchema: {
      type: 'object',
      properties: {
        actualizaciones: {
          type: 'array',
          description: 'Lista de cambios específicos por producto ({ id, precio?, nombre?, imagen_url?, ... }).',
          items: { type: 'object', required: ['id'] },
        },
        ids: { type: 'array', items: { type: 'string' }, description: 'Lista de IDs para aplicar `cambios` o `accion`.' },
        filtro: {
          type: 'object',
          properties: {
            categoria_id: { type: 'string' },
            tipo_stock: { type: 'string', enum: Object.keys(TIPOS_STOCK) },
            lote_id: { type: 'integer' },
          },
        },
        cambios: {
          type: 'object',
          description: 'Campos a aplicar a todos los productos seleccionados; soporta también ajuste_precio_fijo y ajuste_precio_pct.',
        },
        accion: { type: 'string', enum: ['papelera', 'restaurar', 'eliminar_definitivo'] },
      },
    },
  },
  {
    name: 'gestionar_categorias',
    description: 'Lista, crea, edita, ordena o borra categorías y subcategorías de la tienda.',
    inputSchema: {
      type: 'object',
      required: ['accion'],
      properties: {
        accion: { type: 'string', enum: ['listar', 'crear', 'editar', 'borrar', 'ordenar'] },
        id: { type: 'string' },
        nombre: { type: 'string' },
        padre_id: { type: ['string', 'null'] },
        activa: { type: 'boolean' },
        orden: { type: 'integer' },
        ids: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'gestionar_lotes_y_visibilidad',
    description: 'Administra lotes de inversión (reparto automático de costos y precios sugeridos) y publica o vuelve privado el Stock local 2 en la tienda.',
    inputSchema: {
      type: 'object',
      required: ['accion'],
      properties: {
        accion: { type: 'string', enum: ['listar', 'ver', 'crear', 'editar', 'borrar', 'aplicar_sugeridos', 'publicar_local2'] },
        id: { type: 'integer' },
        nombre: { type: 'string' },
        inversion: { type: 'number' },
        meta: { type: 'number' },
        completo: { type: 'boolean' },
        modo: { type: 'string', enum: ['faltantes', 'todos'] },
        publicar: { type: 'boolean', description: 'Usado con accion="publicar_local2": true hace público todo Stock local 2 visible.' },
      },
    },
  },
  {
    name: 'registrar_operacion_financiera',
    description: 'Registra compras, ventas (contado o a crédito con cuotas), abonos, gastos y anulaciones, o consulta el resumen financiero y deudas por cobrar.',
    inputSchema: {
      type: 'object',
      required: ['operacion'],
      properties: {
        operacion: { type: 'string', enum: ['resumen', 'creditos', 'venta', 'compra', 'anular_movimiento', 'gasto', 'anular_gasto', 'abono', 'anular_abono'] },
        id: { type: 'integer' },
        credito_id: { type: 'integer' },
        producto_id: { type: 'string' },
        cantidad: { type: 'integer' },
        precio: { type: 'number' },
        costo: { type: 'number' },
        talla: { type: 'string' },
        nota: { type: 'string' },
        todos: { type: 'boolean' },
        monto: { type: 'number' },
        concepto: { type: 'string' },
        categoria: { type: 'string' },
        gastos: { type: 'array', items: { type: 'object' } },
        credito: { type: 'object' },
      },
    },
  },
  {
    name: 'bd_esquema',
    description: 'Inspecciona todas las tablas, columnas, restricciones CHECK, índices y conteo de filas de la base de datos D1.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bd_consultar',
    description: 'Ejecuta cualquier consulta SQL de solo lectura (SELECT / WITH / EXPLAIN) parametrizada en D1. Bloquea tablas de credenciales/sesiones.',
    inputSchema: {
      type: 'object',
      required: ['sql'],
      properties: {
        sql: { type: 'string' },
        params: { type: 'array', items: { type: ['string', 'number', 'null', 'boolean'] } },
      },
    },
  },
  {
    name: 'bd_ejecutar',
    description: 'Ejecuta SQL parametrizado de escritura (INSERT, UPDATE, DELETE o lotes) directo en D1 con respaldo automático previo en R2 y purga de caché. Bloquea tablas de acceso.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string' },
        params: { type: 'array', items: { type: ['string', 'number', 'null', 'boolean'] } },
        sentencias: {
          type: 'array',
          items: {
            type: 'object',
            required: ['sql'],
            properties: {
              sql: { type: 'string' },
              params: { type: 'array' },
            },
          },
        },
        respaldo_previo: { type: 'boolean', description: 'Por defecto true: guarda snapshot JSON en R2 antes de escribir.' },
        permitir_esquema: { type: 'boolean', description: 'Por defecto false: exige true para CREATE/ALTER/DROP.' },
      },
    },
  },
  {
    name: 'crear_respaldo',
    description: 'Guarda un respaldo JSON completo de las tablas de la tienda en el bucket R2 (alexashop-fotos/respaldos/...).',
    inputSchema: { type: 'object', properties: {} },
  },
];

export async function ejecutarHerramienta(nombre, args = {}, env, ctx) {
  switch (nombre) {
    case 'estado_tienda': return toolEstadoTienda(env);
    case 'buscar_productos': return toolBuscarProductos(args, env);
    case 'subir_foto': return subirFotoDesdeArgs(args, env);
    case 'crear_productos_lote': return toolCrearProductosLote(args, env);
    case 'actualizar_productos_lote': return toolActualizarProductosLote(args, env);
    case 'gestionar_categorias': return toolGestionarCategorias(args, env);
    case 'gestionar_lotes_y_visibilidad': return toolGestionarLotes(args, env);
    case 'registrar_operacion_financiera': return toolFinanzas(args, env, ctx);
    case 'bd_esquema': return toolBdEsquema(env);
    case 'bd_consultar': return toolBdConsultar(args, env);
    case 'bd_ejecutar': return toolBdEjecutar(args, env);
    case 'crear_respaldo': return guardarRespaldoR2(env, 'agente');
    default: falla(404, `Herramienta desconocida: ${nombre}`);
  }
}

// --- endpoints HTTP (/api/mcp y /api/agente/*) -------------------------------------------
async function procesarMensajeRpc(msg, env, ctx) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Solicitud JSON-RPC no válida.' } };
  }
  const id = msg.id;
  const esNotificacion = id === undefined;

  if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
    return null;
  }
  if (msg.method === 'initialize') {
    const version = msg.params?.protocolVersion || '2025-03-26';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: version === '2024-11-05' ? '2024-11-05' : '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'alexashop-cloud-mcp', version: '1.0.0' },
        instructions: 'Servidor MCP de Tiendas Alexa (alexashop.cc). Usa estado_tienda antes de crear productos para verificar categorías y visibilidad de Stock local 2.',
      },
    };
  }
  if (msg.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (msg.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: HERRAMIENTAS } };
  if (msg.method === 'tools/call') {
    const nombre = String(msg.params?.name ?? '');
    const args = msg.params?.arguments ?? {};
    try {
      const resultado = await ejecutarHerramienta(nombre, args, env, ctx);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(resultado, null, 2) }],
        },
      };
    } catch (e) {
      const mensaje = e instanceof ErrorApi ? e.message : 'Error interno al ejecutar la herramienta.';
      if (!(e instanceof ErrorApi)) console.error('MCP tool error', nombre, e);
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: mensaje }], isError: true },
      };
    }
  }
  if (esNotificacion) return null;
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Método no soportado: ${msg.method}` } };
}

export async function manejarMcp(req, env, ctx) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_MCP });
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Usa POST con JSON-RPC 2.0.' }), {
      status: 405,
      headers: { ...CORS_MCP, Allow: 'POST, OPTIONS', 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
  await exigirAgente(req, env);
  const cuerpo = await leerJsonAgente(req);
  if (Array.isArray(cuerpo)) {
    const respuestas = [];
    for (const m of cuerpo) {
      const r = await procesarMensajeRpc(m, env, ctx);
      if (r) respuestas.push(r);
    }
    if (!respuestas.length) return new Response(null, { status: 202, headers: CORS_MCP });
    return json(respuestas, 200, CORS_MCP);
  }
  const resp = await procesarMensajeRpc(cuerpo, env, ctx);
  if (!resp) return new Response(null, { status: 202, headers: CORS_MCP });
  return json(resp, 200, CORS_MCP);
}

export async function rutasAgente(req, env, ruta, ctx) {
  await exigirAgente(req, env);
  if (req.method === 'POST' && ruta === 'fotos') return subirFoto(req, env);
  if (req.method === 'POST' && ruta === 'herramienta') {
    const { nombre, argumentos } = await leerJsonAgente(req);
    if (!nombre) falla(400, 'Falta `nombre` de la herramienta.');
    const resultado = await ejecutarHerramienta(String(nombre), argumentos || {}, env, ctx);
    return json(resultado);
  }
  if (req.method === 'GET' && ruta === 'herramientas') return json({ herramientas: HERRAMIENTAS });
  return falla(404, 'Ruta de agente no encontrada.');
}
