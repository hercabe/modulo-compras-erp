# Prácticas de 20 minutos (guía del docente)

Cada práctica: **3 min contexto · 7 min ejecución · 6 min revisión · 4 min discusión**. Solo el docente opera la app; la clase mira y decide.

Antes de cada clase:
- `/configuracion` → "Cargar / seleccionar demo DEMO-COMPRAS". Si el escenario ya se usó, "Reiniciar escenario" (escribiendo el código). El reinicio borra solo los datos de ese escenario semilla; **no** toca Gmail (informa cuántos borradores quedaron allá) ni escenarios importados.
- Encabezado: verificar el modo de IA (**real** / **offline**) y si Gmail está conectado. En offline todo resultado se rotula "fixture/ficticio" y no hay búsqueda web.
- El reloj de negocio del seed está congelado en la fecha de carga, 10:00 (Buenos Aires). Se puede mover en `/configuracion` → Reloj de negocio; no cambia el reloj del sistema.

---

## 1. Requisición técnica → proveedores reales con evidencia (modo real)

**Contexto (3').** El agente busca en la web como lo haría una persona ("proveedores de X en Buenos Aires") y lista proveedores reales de CABA y el conurbano. Marca qué datos leyó en la web del proveedor y cuáles quedan a confirmar; nunca deduce un email.

**Ejecución (7').**
1. `/solicitar-compra`: un renglón técnico concreto, p. ej. "Guantes de nitrilo descartables sin polvo, talle L, espesor 0,1 mm, caja x100", cantidad 50 cajas, unidad `caja`, fecha a 15 días, lugar de entrega. Especificaciones como `clave: valor` por línea.
2. "Enviar requisición". Aparece el progreso de la ejecución (Agente 1): búsquedas, páginas leídas, verificación. Puede tardar 1–4 min; si se cierra la pestaña, sigue en el servidor.

**Revisión (6').** `/agentes/proveedores`:
- Una sola lista de proveedores: primero los que tienen la **dirección leída en su web**; después los que tienen dirección informada por la búsqueda o sin dirección ("zona a confirmar"). Se pueden aprobar ambos: decide el docente. Los que están **fuera de zona** aparecen aparte y no se pueden aprobar.
- Por renglón: compatibilidad (`cumple` / `cumple parcialmente`, con qué difiere / `sin verificar`), web y página de producto, **contacto verificado** (solo si el email aparece en una página oficial leída) y criterios con enlace a la evidencia.
- Abrir 1–2 enlaces de evidencia y contrastar.
- Marcar renglones y "Aprobar renglones marcados" o "Rechazar". La aprobación es por renglón, nunca global.

**Discusión (4').** ¿Qué afirmaciones quedaron "sin confirmar" y por qué? ¿Qué cambiaría en la especificación para mejorar la búsqueda? Si se revisa un renglón (`/erp/requisiciones/<id>` → "Registrar revisión"), se crea una nueva versión y los resultados anteriores quedan desactualizados.

> Si falla: el error queda explicado en la ejecución (p. ej. "Falta configurar ANTHROPIC_API_KEY"). "Reintentar" no duplica nada.
>
> Las requisiciones de la semilla vienen sin búsqueda hecha: en `/agentes/proveedores` elegí cualquiera, en el estado que esté, y tocá "Buscar proveedores". Se puede repetir: no toca lo ya aprobado. En borradores y requisiciones ordenadas, cerradas o canceladas los resultados son solo de consulta.
>
> El agente no descarta proveedores por no cumplir del todo: los muestra como "cumple parcialmente" con el motivo. Si junta menos de 5, o algún renglón queda sin ninguno, hace hasta dos vueltas más ampliando los términos.

---

## 2. Revisión de candidatos → borradores en Gmail (sin búsqueda en vivo)

**Contexto (3').** De la lista corta al pedido de cotización: un correo por proveedor, revisado por una persona, que **nunca se envía automáticamente**.

**Ejecución (7').**
1. `/agentes/proveedores`: la requisición "Embalaje para muestras a clientes" tiene 2 candidatos **ficticios de seed** (sin búsqueda real). FIC-BETA cumple ambos renglones; FIC-DELTA no informa el ECT de la caja. Aprobar FIC-BETA en ambos renglones; en FIC-DELTA aprobar solo el film.
2. `/agentes/cotizaciones` → "Crear o reutilizar RFQ" sobre esa requisición (repetirlo no duplica).
3. "Redactar correos (Agente 2)". Con IA real, apertura y cierre son redactados; en offline, plantilla rotulada.

**Revisión (6').**
- Un correo por proveedor; cada uno incluye solo los renglones aprobados para ese proveedor. Editar asunto o cuerpo y "Guardar cambios".
- Con Gmail conectado: "Crear borrador en Gmail" → "Abrir borradores de Gmail" para verlo allá. Si hubo un corte, "Verificar en Gmail" reconcilia por marcador sin duplicar.
- Proveedores sin email: no se les redacta y no bloquean. Si después se carga el contacto (Agente 1 → «Cargar contacto verificado») basta con volver a redactar. Si se aprueban proveedores nuevos después de crear el RFQ: «Sumar proveedores aprobados» y redactar (los que ya tienen borrador en Gmail no se duplican).
- Sin Gmail: "Marcar envío simulado". Con todos los borradores creados en Gmail (estado *borradores listos*), el docente envía desde Gmail a mano y registra "Confirmar envío manual".

**Discusión (4').** ¿Qué información mínima necesita el proveedor para cotizar comparable (cantidad, unidad, base de precio, IVA, plazo, lugar)? ¿Por qué FIC-DELTA no recibe la caja?

---

## 3. Filtrar y aprobar una agrupación (Agente 3)

**Contexto (3').** Consolidar necesidades del mismo rubro de compra (lo que suele vender un mismo proveedor) mejora el poder de compra, pero no todo conviene juntarlo (urgencias, fechas lejanas, destinos, bienes con servicios).

**Ejecución (7').**
1. `/agentes/planificacion`: filtrar por solicitante, área o rango de fechas requeridas (p. ej. hasta 30 días).
2. "Proponer agrupación (Agente 3)". La IA agrupa por rubro de compra con su conocimiento del mercado (p. ej. cajas, film y pallets → embalaje), usando el rubro del catálogo como pista. Las reglas fijas se validan después (2 o más necesidades, fechas dentro de 21 días, sin mezclar bienes y servicios); lo que no las cumple se descarta y se informa. En modo offline se agrupa solo por rubro del catálogo.

**Revisión (6').**
- Revisar cada grupo: necesidades incluidas, cantidades y justificación.
- "Ajustar" una cantidad; "Aprobar plan" o "Rechazar". La aprobación reserva cantidades: dos planes no pueden reservar la misma necesidad.
- "Convertir grupo en RFQ": un renglón por artículo (las necesidades del mismo artículo se suman) y se invita, por el grupo completo, a los proveedores aprobados en el Agente 1 para alguna necesidad del grupo. Si todavía no hay ninguno, el RFQ queda en borrador: aprobar en el Agente 1 y usar "Sumar proveedores aprobados".

**Discusión (4').** ¿La IA juntó bien los rubros (¿lo vendería el mismo proveedor?)? ¿Cuándo conviene **no** agrupar (urgencias, destinos distintos)?

---

## 4. Reclamo del saldo de una OC parcial (filtros 4/10)

**Contexto (3').** Seguimiento de entregas: se reclama **solo lo pendiente**, a quien corresponde y con datos verificables.

**Ejecución (7').**
1. `/configuracion` → Reloj de negocio: adelantar 4 días (la OC de filtros de aire se comprometió para la fecha de carga + 3; con 4 de 10 recibidos queda atrasada por 6 unidades).
2. `/agentes/entregas`, filtro "Solo atrasadas": aparecen rodamientos (atrasada, sin recepción) y filtros (saldo 6).
3. En el bloque del proveedor de filtros (FIC-GAMMA): dejar marcado el renglón → "Generar borrador de reclamo".

**Revisión (6').**
- El correo menciona OC, renglón, pedido 10, recibido 4, **pendiente 6**, fecha comprometida y días de atraso. No reclama lo ya recibido.
- Opcional: `/erp/ordenes-compra` → "Registrar recepción" de 6 unidades y volver a `/agentes/entregas`: el renglón desaparece; un reclamo generado antes queda desactualizado y no se publica.

**Discusión (4').** ¿Qué hacer si el proveedor no responde? ¿Qué evidencia de recepción debería existir antes de reclamar?

Al terminar: volver el reloj a la fecha original o reiniciar el escenario.

---

## 5. RFQ vencidos → comparativa con empate y oferta faltante

**Contexto (3').** Comparar ofertas exige homogeneizar (IVA, base de precio, cantidades, fletes). La comparativa es numérica y determinística; la IA solo comenta.

**Ejecución (7').**
1. `/erp` (barrido automático al entrar) o `/agentes/comparativas` → "Revisar vencidos". Los tres RFQ vencidos del seed generan su comparativa; el de aceite (vence en 5 días) no.
2. Mirar el progreso del Agente 5 (cálculo + comentario).

**Revisión (6').**
- Tornillería: **empate** en tuercas (dos proveedores con el mismo total comparable); una oferta con precio total bruto convertida a unitario neto.
- Cajas y film: un proveedor **no cotizó** un renglón; ofertas con **IVA desconocido** o **base desconocida** quedan sin comparar con el motivo visible.
- Pallets: **flete prorrateado** entre renglones; una **oferta tardía** queda fuera hasta que el docente use "Registrar excepción" con justificación.
- Comentario de IA: máximo 5 puntos, **sin ganador global**.

**Discusión (4').** ¿Cómo desempatar (plazo, condición de pago, historial)? ¿Se pide aclaración al que no cotizó o se adjudica por renglón? Cierre: `/erp/ordenes-compra` → "Adjudicar y generar OC" por renglón.
