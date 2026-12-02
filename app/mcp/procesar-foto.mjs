// Procesamiento local de imágenes (1200px + 600px en WebP ligero) antes de subirlas a R2.
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import sharp from 'sharp';

const MAX_BYTES = 2 * 1024 * 1024;

/** Elimina solo el fondo blanco puro conectado a los bordes (respeta blancos internos del producto). */
async function quitarFondoBlancoBorde(instancia) {
  const { data, info } = await instancia
    .resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width: w, height: h } = info;
  const total = w * h;
  const visitado = new Uint8Array(total);
  const cola = new Int32Array(total);
  let ini = 0, fin = 0;

  const esBlancoPuro = (idx) => {
    const o = idx * 4;
    return data[o] >= 246 && data[o + 1] >= 246 && data[o + 2] >= 246 && data[o + 3] > 0;
  };
  const encolar = (x, y) => {
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    const idx = y * w + x;
    if (visitado[idx] || !esBlancoPuro(idx)) return;
    visitado[idx] = 1;
    cola[fin++] = idx;
  };

  for (let x = 0; x < w; x++) { encolar(x, 0); encolar(x, h - 1); }
  for (let y = 1; y < h - 1; y++) { encolar(0, y); encolar(w - 1, y); }

  while (ini < fin) {
    const idx = cola[ini++];
    data[idx * 4 + 3] = 0;
    const x = idx % w;
    const y = (idx - x) / w;
    encolar(x - 1, y);
    encolar(x + 1, y);
    encolar(x, y - 1);
    encolar(x, y + 1);
  }

  return sharp(data, { raw: { width: w, height: h, channels: 4 } });
}

export async function procesarImagenLocal(rutaImagen, { quitarFondoBlanco = false } = {}) {
  const abs = resolve(String(rutaImagen ?? ''));
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new Error(`No existe el archivo de imagen: ${abs}`);
  }

  let base = sharp(abs).rotate();
  const meta = await base.clone().metadata();
  if (quitarFondoBlanco) base = await quitarFondoBlancoBorde(base);

  let grande = await base
    .clone()
    .resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 85, alphaQuality: 90 })
    .toBuffer();

  if (grande.byteLength > 1.9 * 1024 * 1024) {
    grande = await base
      .clone()
      .resize(1000, 1000, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 72, alphaQuality: 80 })
      .toBuffer();
  }

  const chica = await base
    .clone()
    .resize(600, 600, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 82, alphaQuality: 85 })
    .toBuffer();

  if (grande.byteLength > MAX_BYTES || chica.byteLength > MAX_BYTES) {
    throw new Error(`La imagen sigue pesando más de 2 MB tras optimizarla (${abs}).`);
  }

  return { grande, chica, ancho: meta.width ?? null, alto: meta.height ?? null };
}

export async function subirImagenLocal(rutaImagen, opciones = {}, { urlBase, token }) {
  if (!token) throw new Error('Falta AGENTE_TOKEN para subir la foto.');
  const { grande, chica, ancho, alto } = await procesarImagenLocal(rutaImagen, opciones);
  const form = new FormData();
  form.set('1200', new Blob([grande], { type: 'image/webp' }), '1200.webp');
  form.set('600', new Blob([chica], { type: 'image/webp' }), '600.webp');

  const r = await fetch(`${urlBase.replace(/\/$/, '')}/api/agente/fotos`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const datos = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(datos?.error || `Error al subir foto (HTTP ${r.status}).`);
  return {
    url: datos.url,
    miniatura_url: datos.url.replace('-1200.', '-600.'),
    url_publica: `${urlBase.replace(/\/$/, '')}${datos.url}`,
    ancho,
    alto,
  };
}
