#!/usr/bin/env node
// Servidor MCP local (stdio) para AlexaShop: procesa fotos locales con sharp y ejecuta herramientas en Cloudflare.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { HERRAMIENTAS } from '../worker/agente.js';
import { subirImagenLocal } from './procesar-foto.mjs';

const DIR_ACTUAL = dirname(fileURLToPath(import.meta.url));

function leerEnvLocal() {
  const rutaEnv = join(DIR_ACTUAL, '.env');
  const vars = {};
  if (!existsSync(rutaEnv)) return vars;
  for (const linea of readFileSync(rutaEnv, 'utf8').split(/\r?\n/)) {
    const t = linea.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    vars[k] = v;
  }
  return vars;
}

const envLocal = leerEnvLocal();
const URL_BASE = (process.env.ALEXASHOP_URL || envLocal.ALEXASHOP_URL || 'https://alexashop.cc').replace(/\/$/, '');
const TOKEN = process.env.AGENTE_TOKEN || envLocal.AGENTE_TOKEN || '';

const PROPS_RUTA_LOCAL = {
  ruta_imagen: {
    type: 'string',
    description: 'Ruta local al archivo de imagen en tu computadora (JPG/PNG/WebP). Se optimiza a 1200px + 600px WebP y se sube directo a R2.',
  },
  quitar_fondo_blanco: {
    type: 'boolean',
    description: 'Opcional (por defecto false). Si es true, quita el fondo blanco puro conectado a los bordes antes de subir.',
  },
};

function enriquecerEsquemas(lista) {
  return lista.map((t) => {
    const copia = structuredClone(t);
    if (copia.name === 'subir_foto') {
      Object.assign(copia.inputSchema.properties, PROPS_RUTA_LOCAL);
    } else if (copia.name === 'crear_productos_lote') {
      Object.assign(copia.inputSchema.properties.productos.items.properties, PROPS_RUTA_LOCAL);
    } else if (copia.name === 'actualizar_productos_lote') {
      copia.inputSchema.properties.actualizaciones.items.properties = {
        ...(copia.inputSchema.properties.actualizaciones.items.properties || {}),
        ...PROPS_RUTA_LOCAL,
      };
      copia.inputSchema.properties.cambios.properties = {
        ...(copia.inputSchema.properties.cambios.properties || {}),
        ...PROPS_RUTA_LOCAL,
      };
    }
    return copia;
  });
}

const HERRAMIENTAS_LOCALES = enriquecerEsquemas(HERRAMIENTAS);

async function conConcurrencia(items, limite, fn) {
  const salida = new Array(items.length);
  let cursor = 0;
  const obreros = Array.from({ length: Math.min(limite, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      salida[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(obreros);
  return salida;
}

async function prepararItemConFoto(item) {
  if (!item || typeof item !== 'object') return item;
  const copia = { ...item };
  const ruta = copia.ruta_imagen;
  const quitarFondoBlanco = Boolean(copia.quitar_fondo_blanco);
  delete copia.ruta_imagen;
  delete copia.quitar_fondo_blanco;
  if (!copia.imagen_url && ruta) {
    const subida = await subirImagenLocal(ruta, { quitarFondoBlanco }, { urlBase: URL_BASE, token: TOKEN });
    copia.imagen_url = subida.url;
  }
  return copia;
}

async function llamarNube(nombre, argumentos) {
  if (!TOKEN) throw new Error('Falta AGENTE_TOKEN en el entorno o en app/mcp/.env.');
  const r = await fetch(`${URL_BASE}/api/agente/herramienta`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ nombre, argumentos }),
  });
  const datos = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(datos?.error || `Error HTTP ${r.status} al llamar a ${nombre}.`);
  return datos;
}

async function ejecutarLocal(nombre, args = {}) {
  if (nombre === 'subir_foto' && args.ruta_imagen) {
    return subirImagenLocal(
      args.ruta_imagen,
      { quitarFondoBlanco: Boolean(args.quitar_fondo_blanco) },
      { urlBase: URL_BASE, token: TOKEN }
    );
  }
  if (nombre === 'crear_productos_lote' && Array.isArray(args.productos)) {
    const productos = await conConcurrencia(args.productos, 4, prepararItemConFoto);
    return llamarNube(nombre, { ...args, productos });
  }
  if (nombre === 'actualizar_productos_lote') {
    const copia = { ...args };
    if (Array.isArray(copia.actualizaciones)) {
      copia.actualizaciones = await conConcurrencia(copia.actualizaciones, 4, prepararItemConFoto);
    }
    if (copia.cambios?.ruta_imagen) {
      copia.cambios = await prepararItemConFoto(copia.cambios);
    }
    return llamarNube(nombre, copia);
  }
  return llamarNube(nombre, args);
}

const server = new Server(
  { name: 'alexashop', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: HERRAMIENTAS_LOCALES,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const nombre = request.params.name;
  const args = request.params.arguments || {};
  try {
    const resultado = await ejecutarLocal(nombre, args);
    return {
      content: [{ type: 'text', text: JSON.stringify(resultado, null, 2) }],
    };
  } catch (e) {
    return {
      content: [{ type: 'text', text: e?.message || String(e) }],
      isError: true,
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
