// Pruebas de punta a punta del servidor MCP (remoto /api/mcp y puente local stdio) y herramientas de agente IA.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RAIZ } from '../herramientas/comun.mjs';
import { procesarImagenLocal, subirImagenLocal } from '../mcp/procesar-foto.mjs';

const requireMcp = createRequire(join(RAIZ, 'mcp/package.json'));
const sharp = requireMcp('sharp');

const PUERTO = 8793;
const URL_BASE = `http://localhost:${PUERTO}`;
const TOKEN = 'token-secreto-agente-de-prueba-1234567890';
let servidor;
let estadoDir;
let tempImgsDir;

const wrangler = (args, env = {}) =>
  execFileSync(process.execPath, [join(RAIZ, 'node_modules/wrangler/bin/wrangler.js'), ...args], {
    cwd: RAIZ,
    env: { ...process.env, ...env },
    stdio: 'pipe',
  });

async function esperarServidor() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${URL_BASE}/api/catalogo`)).ok) return;
    } catch { /* aún no arranca */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('El Worker de prueba para agente no arrancó.');
}

async function crearPngPrueba(ruta, { ancho = 1600, alto = 1600, r = 25, g = 45, b = 90, bordeBlanco = false } = {}) {
  if (!bordeBlanco) {
    await sharp({ create: { width: ancho, height: alto, channels: 3, background: { r, g, b } } })
      .png()
      .toFile(ruta);
    return;
  }
  const centro = await sharp({
    create: { width: Math.floor(ancho / 2), height: Math.floor(alto / 2), channels: 3, background: { r, g, b } },
  }).png().toBuffer();
  await sharp({ create: { width: ancho, height: alto, channels: 3, background: { r: 255, g: 255, b: 255 } } })
    .composite([{ input: centro, gravity: 'center' }])
    .png()
    .toFile(ruta);
}

async function rpcHttp(cuerpo, token = TOKEN) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(`${URL_BASE}/api/mcp`, { method: 'POST', headers, body: JSON.stringify(cuerpo) });
  const texto = await r.text();
  let datos = null;
  try { datos = texto ? JSON.parse(texto) : null; } catch { datos = texto; }
  return { estado: r.status, datos };
}

class ClienteMcpStdio {
  constructor(urlBase, token) {
    this.proc = spawn(process.execPath, [join(RAIZ, 'mcp/servidor.mjs')], {
      cwd: join(RAIZ, 'mcp'),
      env: { ...process.env, ALEXASHOP_URL: urlBase, AGENTE_TOKEN: token },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.pendientes = new Map();
    this.nextId = 1;
    this.buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) !== -1) {
        const linea = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!linea) continue;
        const msg = JSON.parse(linea);
        if (msg.id !== undefined && this.pendientes.has(msg.id)) {
          const { resolve, reject } = this.pendientes.get(msg.id);
          this.pendientes.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        }
      }
    });
  }

  enviar(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendientes.delete(id);
        reject(new Error(`Timeout esperando ${method}`));
      }, 20000);
      this.pendientes.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notificar(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  cerrar() {
    this.proc.kill();
  }
}

before(async () => {
  estadoDir = mkdtempSync(join(tmpdir(), 'alexa-agente-bd-'));
  tempImgsDir = mkdtempSync(join(tmpdir(), 'alexa-agente-imgs-'));
  const env = { PERSISTIR: estadoDir };
  wrangler(['d1', 'migrations', 'apply', 'BD', '--local', '--persist-to', estadoDir]);
  execFileSync(process.execPath, [join(RAIZ, 'herramientas/semilla.mjs')], { cwd: RAIZ, env: { ...process.env, ...env }, stdio: 'pipe' });
  servidor = spawn(
    process.execPath,
    [
      join(RAIZ, 'node_modules/wrangler/bin/wrangler.js'),
      'dev', '--local', '--port', String(PUERTO),
      '--local-upstream', `localhost:${PUERTO}`,
      '--persist-to', estadoDir,
      '--var', 'DEV:1',
      '--var', `AGENTE_TOKEN:${TOKEN}`,
      '--var', `SITIO:${URL_BASE}`,
    ],
    { cwd: RAIZ, stdio: 'ignore' }
  );
  await esperarServidor();
});

after(() => {
  servidor?.kill();
  try { if (tempImgsDir) rmSync(tempImgsDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { if (estadoDir) rmSync(estadoDir, { recursive: true, force: true }); } catch { /* Windows puede retener workerd un instante */ }
});

test('autenticación Bearer y métodos HTTP de /api/mcp', async () => {
  const sinToken = await rpcHttp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, '');
  assert.equal(sinToken.estado, 401);

  const malo = await rpcHttp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'token-falso');
  assert.equal(malo.estado, 401);

  const getResp = await fetch(`${URL_BASE}/api/mcp`);
  assert.equal(getResp.status, 405);
});

test('MCP HTTP remoto: initialize, tools/list y estado_tienda', async () => {
  const init = await rpcHttp({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  });
  assert.equal(init.estado, 200);
  assert.equal(init.datos.result.serverInfo.name, 'alexashop-cloud-mcp');

  const notif = await rpcHttp({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif.estado, 202);

  const list = await rpcHttp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.datos.result.tools.length, 12);

  const est = await rpcHttp({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'estado_tienda', arguments: {} },
  });
  const payload = JSON.parse(est.datos.result.content[0].text);
  assert.equal(payload.local2_publico_en_tienda, false);
  assert.ok(Array.isArray(payload.categorias) && payload.categorias.length > 0);
});

test('procesamiento local de imagen (1200 + 600 WebP + quitar fondo blanco) y subida a R2', async () => {
  const foto = join(tempImgsDir, 'producto-blanco.png');
  await crearPngPrueba(foto, { ancho: 1600, alto: 1600, r: 20, g: 30, b: 140, bordeBlanco: true });

  const proc = await procesarImagenLocal(foto, { quitarFondoBlanco: true });
  const metaGrande = await sharp(proc.grande).metadata();
  const metaChica = await sharp(proc.chica).metadata();
  assert.equal(metaGrande.format, 'webp');
  assert.equal(metaGrande.width, 1200);
  assert.equal(metaChica.width, 600);
  assert.equal(metaGrande.hasAlpha, true);

  const subida = await subirImagenLocal(foto, { quitarFondoBlanco: true }, { urlBase: URL_BASE, token: TOKEN });
  assert.match(subida.url, /^\/fotos\/productos\/[0-9a-f-]{36}-1200\.webp$/);

  const [r1200, r600] = await Promise.all([
    fetch(`${URL_BASE}${subida.url}`),
    fetch(`${URL_BASE}${subida.miniatura_url}`),
  ]);
  assert.equal(r1200.status, 200);
  assert.equal(r600.status, 200);
  assert.equal(r1200.headers.get('content-type'), 'image/webp');
  assert.equal(r600.headers.get('content-type'), 'image/webp');
});

test('escenario 12 gorras vía puente MCP stdio: visión -> 12 fotos WebP -> Stock local 2 -> publicar en tienda', async () => {
  const cliente = new ClienteMcpStdio(URL_BASE, TOKEN);
  try {
    const init = await cliente.enviar('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'antigravity-test', version: '1.0' },
    });
    assert.equal(init.serverInfo.name, 'alexashop');
    cliente.notificar('notifications/initialized');

    const { tools } = await cliente.enviar('tools/list');
    assert.equal(tools.length, 12);

    // Asegura categoría GORRAS (si semilla.mjs no la trae aún, la crea por herramienta)
    const estRes = await cliente.enviar('tools/call', { name: 'estado_tienda', arguments: {} });
    const est = JSON.parse(estRes.content[0].text);
    if (!est.categorias.some((c) => c.id === 'GORRAS')) {
      await cliente.enviar('tools/call', {
        name: 'gestionar_categorias',
        arguments: { accion: 'crear', nombre: 'Gorras', activa: true },
      });
    }

    const loteGorras = [];
    for (let i = 1; i <= 12; i++) {
      const ruta = join(tempImgsDir, `gorra-${String(i).padStart(2, '0')}.png`);
      await crearPngPrueba(ruta, { ancho: 1400, alto: 1400, r: i * 18, g: 50 + i * 10, b: 120 });
      loteGorras.push({
        nombre: `Gorra Modelo ${i} Ajustable`,
        categoria_id: 'GORRAS',
        precio: 250,
        talla: 'Ajustable',
        descripcion: `Gorra ajustable diseño ${i}, visera curva.`,
        ruta_imagen: ruta,
      });
    }

    const resCrear = await cliente.enviar('tools/call', {
      name: 'crear_productos_lote',
      arguments: { productos: loteGorras },
    });
    assert.equal(resCrear.isError, undefined);
    const creado = JSON.parse(resCrear.content[0].text);
    assert.equal(creado.total, 12);
    assert.equal(creado.local2_publico_en_tienda, false);
    assert.equal(creado.creados[0].id, 'GORRAS-01');
    assert.equal(creado.creados[11].id, 'GORRAS-12');
    for (const g of creado.creados) {
      assert.equal(g.tipo_stock, 'local2');
      assert.equal(g.precio, 250);
      assert.equal(g.talla, 'Ajustable');
      assert.match(g.imagen_url, /^\/fotos\/productos\/.+-1200\.webp$/);
    }

    // Privado por defecto mientras mostrar_local2 = 0
    const catPrivado = await (await fetch(`${URL_BASE}/api/catalogo`)).json();
    assert.equal(catPrivado.productos.some((p) => p.group === 'GORRAS'), false);

    // Publicar Stock local 2 y verificar en catálogo público
    const resPub = await cliente.enviar('tools/call', {
      name: 'gestionar_lotes_y_visibilidad',
      arguments: { accion: 'publicar_local2', publicar: true },
    });
    assert.equal(JSON.parse(resPub.content[0].text).local2_publico_en_tienda, true);

    const catPublico = await (await fetch(`${URL_BASE}/api/catalogo`)).json();
    const gorrasPublicas = catPublico.productos.filter((p) => p.group === 'GORRAS');
    assert.equal(gorrasPublicas.length, 12);
    assert.equal(gorrasPublicas[0].cents, 25000);
    assert.deepEqual(gorrasPublicas[0].sizes, ['AJUSTABLE']);
    const imgResp = await fetch(`${URL_BASE}${gorrasPublicas[0].thumb}`);
    assert.equal(imgResp.status, 200);
  } finally {
    cliente.cerrar();
  }
});

test('actualización masiva de precios, consultas/escrituras D1 con respaldo R2 y bloqueo de tablas de acceso', async () => {
  // Ajuste de precio masivo (+20% a todas las gorras: 250 -> 300)
  const act = await rpcHttp({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'actualizar_productos_lote',
      arguments: { filtro: { categoria_id: 'GORRAS' }, cambios: { ajuste_precio_pct: 20 } },
    },
  });
  const actDatos = JSON.parse(act.datos.result.content[0].text);
  assert.equal(actDatos.total, 12);

  // Consulta libre SELECT
  const cons = await rpcHttp({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: {
      name: 'bd_consultar',
      arguments: { sql: 'SELECT count(*) AS n, min(precio) AS min_p, max(precio) AS max_p FROM productos WHERE categoria_id = ?', params: ['GORRAS'] },
    },
  });
  const filas = JSON.parse(cons.datos.result.content[0].text).filas;
  assert.equal(filas[0].n, 12);
  assert.equal(filas[0].min_p, 300);
  assert.equal(filas[0].max_p, 300);

  // Bloqueo de tablas de credenciales en consulta y escritura
  const bloq1 = await rpcHttp({
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'bd_consultar', arguments: { sql: 'SELECT * FROM usuarios' } },
  });
  assert.equal(bloq1.datos.result.isError, true);

  const bloq2 = await rpcHttp({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: { name: 'bd_ejecutar', arguments: { sql: 'DELETE FROM sesiones' } },
  });
  assert.equal(bloq2.datos.result.isError, true);

  // Escritura directa D1 con respaldo automático en R2
  const execSql = await rpcHttp({
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: {
      name: 'bd_ejecutar',
      arguments: {
        sql: 'UPDATE productos SET precio = ? WHERE id = ?',
        params: [275, 'GORRAS-01'],
      },
    },
  });
  const execDatos = JSON.parse(execSql.datos.result.content[0].text);
  assert.equal(execDatos.resultados[0].changes, 1);
  assert.match(execDatos.respaldo_r2, /^respaldos\/antes-sql-/);

  const ver = await rpcHttp({
    jsonrpc: '2.0',
    id: 15,
    method: 'tools/call',
    params: { name: 'buscar_productos', arguments: { texto: 'GORRAS-01' } },
  });
  assert.equal(JSON.parse(ver.datos.result.content[0].text).productos[0].precio, 275);
});
