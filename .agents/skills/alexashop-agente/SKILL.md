---
name: alexashop-agente
description: Flujo oficial para operar la tienda AlexaShop (alexashop.cc), subir tandas de fotos locales con nombres generados por visión, actualizar precios/stock y consultar o modificar Cloudflare D1 y R2 usando el servidor MCP `alexashop`.
---

# Agente de Tienda AlexaShop (`alexashop.cc`)

Usa el servidor MCP **`alexashop`** cada vez que el usuario pida subir productos desde imágenes locales, crear o editar inventario, ajustar precios en lote, revisar finanzas/lotes o consultar/modificar la base de datos D1.

## Flujo recomendado para tandas de imágenes (ej. "12 gorras a 250 Lps")

1. **Consultar primero el estado vivo de la tienda**:
   Llama a `estado_tienda` para confirmar:
   - El `categoria_id` exacto (por ejemplo `GORRAS`, `HP`, `MP`, `RPH`, `RPM`, `CHM`, `CMM`, `JYA`, `RLA`, `CTA`).
   - Si existe algún lote activo (`lotes`) al que el usuario quiera asociar los artículos.
   - Si `local2_publico_en_tienda` está en `true` o `false`.
2. **Inspeccionar visualmente CADA imagen**:
   Usa `read_file` sobre cada archivo de imagen indicado por el usuario antes de nombrarlo. Observa color, diseño, marca o bordado visible, material y estilo real de la foto (no inventes características ni marcas que no se vean).
3. **Redactar nombres y descripciones comerciales**:
   - **Nombre** (`nombre`, máx. 120 caracteres): claro, atractivo y específico en español (ej. `"Gorra Negra Bordado Blanco NY"`, `"Gorra Beige Estilo Minimalista"`).
   - **Descripción** (`descripcion`, máx. 1200 caracteres): detalles visibles del artículo + talla/ajuste si aplica.
   - **Talla** (`talla`, máx. 20 caracteres): por ejemplo `"Ajustable"`, `"S · M · L"`, `"42"`.
   - **Stock por defecto**: `crear_productos_lote` usa `tipo_stock: "local2"`, `visible: true`, `disponible: true` por defecto salvo que el usuario indique otro (`local1`, `aparte`, `sin`).
4. **Subir imágenes y crear todo el lote en una sola llamada**:
   Llama a `crear_productos_lote` pasando `ruta_imagen` en cada objeto del arreglo `productos`. El servidor MCP local redimensiona automáticamente a `1200px` y `600px` WebP, sube ambas versiones a R2 (`alexashop-fotos`), guarda los productos en D1 con referencias correlativas (`GORRAS-01`...) y purga la caché de Cloudflare.
   - Usa `quitar_fondo_blanco: true` únicamente cuando las fotos sean recortes sobre fondo blanco puro y el usuario quiera transparencia.
5. **Confirmar visibilidad al usuario**:
   - Si `local2_publico_en_tienda` es `false` y se crearon productos en `local2`, indícale al usuario que quedaron guardados en **Stock local 2 (privado)** y pregúntale si desea publicarlos ahora con `gestionar_lotes_y_visibilidad` (`accion: "publicar_local2"`, `publicar: true`), o si el usuario pidió publicarlos de una vez, ejecútalo y confírmalo con los enlaces `https://alexashop.cc/producto/...`.

## Consultas libres y edición directa de D1

- Para preguntas de negocio o búsquedas complejas usa `buscar_productos`, `registrar_operacion_financiera` (`operacion: "resumen"`) o `bd_consultar` (solo `SELECT`/`WITH`).
- Para cambios masivos que no cubran las herramientas de negocio usa `bd_ejecutar`, que crea automáticamente un respaldo JSON previo en R2 (`respaldos/antes-sql-...`). Nunca intentes acceder ni modificar tablas de credenciales (`usuarios`, `sesiones`, `passkeys`, `retos`, `codigos`, `intentos`).
