# Tiendita con confirmación automática de pagos Yape

Tienda web de pedidos que confirma los pagos Yape **automáticamente** leyendo las
notificaciones de un celular Android, sin que nadie del negocio tenga que revisar.

Está diseñada para que **un pago nunca se asigne al pedido equivocado**. Si algo
es dudoso, el pago queda retenido y pasa a soporte; el sistema nunca adivina.

```
 Cliente ──► Tienda web ──► Pedido con MONTO ÚNICO (ej. S/ 29.87)
                                   │
 Cliente paga con Yape ──► Celular del negocio recibe la notificación
                                   │  (app "Yape Listener" la reenvía firmada)
                                   ▼
                            Servidor (Node + PostgreSQL)
                                   │
 Cliente escribe el CÓDIGO DE SEGURIDAD (3 dígitos) ──► monto + código coinciden
                                   ▼
                            ✅ Pedido pagado (automático)
```

## Cómo evita confundir pagos

| Regla | Qué evita |
|---|---|
| Cada pedido vigente tiene un **monto único** (precio − 1…99 céntimos). La unicidad la garantiza la base de datos (`PRIMARY KEY`), no el código. | Que dos pedidos simultáneos tengan el mismo monto. |
| El **precio de lista nunca** se asigna (ningún pedido recibe 29.90). | Que un pago "de costumbre" por el precio normal coincida con otro cliente. |
| Un monto usado no se reutiliza durante `AMOUNT_COOLDOWN_MIN`. | Que alguien repita el monto de su compra anterior y coincida con otro pedido. |
| Para confirmar se exige **monto + código de seguridad** de Yape + ventana de tiempo + pago no asignado + **un solo candidato**. | Asignaciones cruzadas, aunque alguien pague por error el monto de otro pedido. |
| "Pagué otro monto": el cliente declara cuánto pagó + su código. Solo se confirma si pagó **más**, y si ese monto **no** está reservado por otro pedido. | Que alguien reclame el pago de otra persona. |
| Pagos **sin código** (Plin u otros bancos): **nunca** automáticos, siempre pasan por soporte. | Asignar a ciegas. |
| Dos pagos posibles para el mismo pedido se marcan como **ambiguos** y van a soporte. | Elegir "el más probable". |
| Máximo 5 intentos de código por pedido. | Adivinar códigos por fuerza bruta. |
| Si el celular deja de enviar su latido por más de 3 min, **la tienda pausa los pedidos**. | Que alguien pague mientras nadie está escuchando. |
| Notificaciones duplicadas se descartan; las de otras apps se ignoran. | Pagos contados dos veces, o notificaciones falsas creadas por otra app. |

Todas estas reglas están cubiertas por pruebas automáticas (`backend/test/flow.test.js`),
incluida una prueba con 60 pedidos simultáneos y otra donde dos pedidos reclaman el mismo pago a la vez.

## Estructura

```
docker-compose.yml     PostgreSQL + app
.env.example           configuración (cópialo a .env)
config/                pon aquí tu qr-yape.png
backend/               servidor Node.js (API, tienda, panel admin)
  src/matching.js      ← reglas de confirmación de pagos
  src/parser.js        ← interpreta el texto de la notificación de Yape
  src/orders.js        ← asignación de montos únicos
  scripts/simulate.js  simulador de notificaciones (sin celular)
  test/                pruebas
android/               app "Yape Listener" (Kotlin)
.github/workflows/     compila la APK en GitHub Actions
```

## 1. Levantar el servidor

Requisitos: Docker y Docker Compose. También funciona en paneles que despliegan desde un repositorio con `docker-compose.yml` (Coolify, Dokploy, EasyPanel, etc.): configura las variables de `.env.example` en el panel. Las obligatorias son `POSTGRES_PASSWORD`, `DEVICE_SECRET` y `ADMIN_PASSWORD`. Para el QR, en un panel es más cómodo usar `QR_IMAGE_URL`.

```bash
cp .env.example .env
# Edita .env: POSTGRES_PASSWORD, DEVICE_SECRET, ADMIN_PASSWORD, YAPE_PHONE, etc.
# Para generar claves:  openssl rand -hex 24
cp /ruta/a/tu/qr.png config/qr-yape.png     # opcional, se muestra al pagar
docker compose up -d --build
```

- Tienda: `http://TU_SERVIDOR:3000/`
- Panel admin: `http://TU_SERVIDOR:3000/admin/` (usuario y clave de `.env`)

**Usa HTTPS en producción.** Pon un proxy delante. Ejemplo con Caddy, que obtiene el certificado solo:

```
tienda.midominio.com {
    reverse_proxy localhost:3000
}
```

o con Nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

La base de datos no se expone a internet; sus datos persisten en el volumen `pgdata`.

## ¿A qué número o QR yapean los clientes?

Al número y QR de **la cuenta Yape del celular donde instalas la app Yape Listener**. Ese celular es la "caja": recibe la notificación de cada pago y la reenvía al sistema.

```
Celular de la TIENDA (A)                     Celular del CLIENTE (B)
 ├─ Yape (cuenta que recibe pagos)   ◄─────── yapea S/ 9.97 al número/QR de A
 └─ Yape Listener (reenvía la notificación al servidor)
```

Configúralo en **Panel admin → Configurar Yape**: el número, el nombre del titular y el QR. Para el QR, en Yape entra a tu QR, descarga la imagen y súbela ahí. Estos datos se muestran al cliente en la página de pago. (Las variables `YAPE_PHONE`, `YAPE_HOLDER` y `QR_IMAGE_URL` siguen funcionando como valores por defecto.)

## Primera prueba con Yape real

1. Celular A: Yape con las notificaciones activadas, más Yape Listener instalada y configurada (ver sección 3). En el panel, la pestaña *Configurar Yape* debe mostrar "Celular real conectado".
2. Abre la tienda y haz un pedido del producto de S/ 10: te pedirá, por ejemplo, **S/ 9.97**. Si quieres arriesgar menos, crea en *Productos* uno de S/ 2.
3. Desde otro celular (B), yapea **exactamente** ese monto al número o QR de A.
4. En la constancia de B busca el **código de seguridad** (3 dígitos) y escríbelo en la página del pedido.
5. El pedido debe pasar a ✅ en segundos. En *Notificaciones* verás el texto exacto que llegó.
6. Si sale "no reconocido", el formato de Yape es distinto al esperado. Copia ese texto, ajusta `backend/src/parser.js` y vuelve a desplegar.

## 2. Simulador y celular real (conviven)

El simulador está activo por defecto (`SIMULATOR_ENABLED=true`) y funciona **al mismo tiempo** que el celular real:

- Todo pago enviado por el simulador queda marcado como **PRUEBA**. No suma en "Cobrado hoy" ni en el reporte mensual, y los pedidos que confirme aparecen como **"PRUEBA · no entregar"**.
- **Antes de conectar el celular real**, el botón *Simular celular conectado* mantiene la tienda abierta para que puedas probar.
- **Cuando conectes el celular real**, solo cuenta el real: si se apaga, la tienda se pausa aunque el simulador siga enviando latidos.

Para probar:

1. Panel admin → Resumen → **Simular celular conectado** (solo hace falta si aún no conectaste el celular real).
2. Abre la tienda, haz un pedido y anota el monto (ej. 9.97).
3. Panel admin → simulador: monto `9.97`, código `427` → **Enviar notificación**.
4. En la página del pedido escribe `427` → ✅ confirmado.

Desde la terminal:

```bash
docker compose exec app node scripts/simulate.js --amount 9.97 --code 427 --name "Juan P."
docker compose exec app node scripts/simulate.js --heartbeat
```

Prueba también los casos difíciles: pagar el precio exacto (`10.00`), pagar sin código, pagar el monto de otro pedido abierto…

## Productos y precios

Vienen tres productos de ejemplo de **S/ 10, S/ 13 y S/ 15**. En el panel → **Productos** puedes crear los que quieras con cualquier precio (mínimo S/ 2), editarlos o desactivarlos. No hay stock: el sistema solo se encarga de los pagos.

Cada pedido paga el precio menos unos céntimos que lo identifican. Por ejemplo, un producto de S/ 10 se paga S/ 9.97 o S/ 9.95.

## 3. La app Android ("Yape Listener")

La app es mínima: escucha las notificaciones **solo de Yape** y las reenvía tal cual
al servidor, firmadas con `DEVICE_SECRET` (HMAC-SHA256; el secreto nunca viaja por la red).
No toca la base de datos. Toda la lógica está en el servidor, así que si Yape cambia
el texto de sus notificaciones **no hay que reinstalar la app**: solo se ajusta `backend/src/parser.js`.

También incluye:

- una **cola offline**: si no hay internet, reintenta sola hasta enviar (WorkManager);
- un **latido** cada 60 s: si la app muere, la tienda se pausa automáticamente;
- al reconectarse, reenvía las notificaciones de Yape que sigan visibles (el servidor descarta duplicados).

### Descargar la APK

Cada cambio en `android/` que se sube a `main` compila la APK y la publica en **Releases** del repositorio. También puedes lanzarlo a mano: *Actions → Android APK → Run workflow*.

Enlace directo a la última versión (ábrelo desde el celular):

```
https://github.com/srg-cp/yape-tienda/releases/latest/download/yape-listener.apk
```

> Si el repositorio es **privado**, el enlace solo funciona con tu sesión de GitHub iniciada. Descárgala en la PC y pásala al celular, o haz el repositorio público.

**Actualizar sin desinstalar (opcional).** Sin configurar nada, cada compilación se firma con una llave distinta, así que para instalar una versión nueva hay que desinstalar la anterior. Para usar siempre la misma firma, genera una llave una sola vez:

```bash
keytool -genkeypair -v -keystore yape.jks -alias yape -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 yape.jks        # en Windows: certutil -encode yape.jks yape.b64
```

y crea estos *secrets* en GitHub (*Settings → Secrets and variables → Actions*): `ANDROID_KEYSTORE_BASE64` (el contenido en base64), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`yape`) y `ANDROID_KEY_PASSWORD`. Guarda `yape.jks` en un lugar seguro y no lo subas al repositorio.

Otras formas de compilar: con **Android Studio** (abre `android/` → *Build → Build APK(s)*) o con **Docker**: `docker build --target export --output type=local,dest=./apk android/`.

### Configurar el celular

1. Instala la APK. Hay que permitir "orígenes desconocidos".
2. Abre la app y completa la **URL del servidor** (`https://tienda.midominio.com`) y la **clave secreta** (`DEVICE_SECRET`). Pulsa **Guardar y probar conexión**.
3. Pulsa **1. Dar permiso de leer notificaciones** y activa *Yape Listener*.
4. Pulsa **2. Quitar optimización de batería**.
5. En Xiaomi, Huawei, Oppo, Vivo o Samsung, activa también *Inicio automático* y quita las restricciones de batería en los ajustes de la app. Si no lo haces, el sistema puede cerrarla.
6. En Yape, activa las notificaciones de pagos recibidos.
7. Deja el celular **cargando y con internet** (wifi + datos de respaldo). Activa la **hora automática**: el servidor rechaza firmas con más de 5 min de desfase.

El panel admin muestra "Celular conectado" cuando todo está bien.

> Usa un celular dedicado solo a esto. La app solo reenvía notificaciones de los
> paquetes configurados (por defecto `com.bcp.innovacxion.yapeapp`).

### Si Yape cambia el formato

Panel admin → **Notificaciones**. Si aparecen notificaciones de Yape como "no reconocido",
copia el texto y ajusta las expresiones regulares de `backend/src/parser.js`
(agrega un caso en `test/parser.test.js`). Luego reconstruye con `docker compose up -d --build`.

## 4. Operación diaria (panel admin)

- **Resumen:** estado del celular, pedidos pendientes y cobrado hoy.
- **Soporte:** casos enviados por clientes. Cada caso muestra los pagos sin asignar cercanos en el tiempo, con las coincidencias resaltadas en verde. Asigna con un clic (es definitivo) o rechaza el caso con un mensaje que verá el cliente.
- **Pedidos:** marca los pedidos pagados como *Entregado*, o cancela los no pagados.
- **Pagos:** pagos sin asignar. Si nadie los reclama, márcalos como *Por devolver* y luego como *Devuelto*.
- **Notificaciones:** todo lo que envió el celular, tal cual.
- **Productos:** alta, edición y desactivación de productos.
- **Reporte:** CSV mensual con precio de lista, descuento, monto cobrado, pagador y código. Sirve para tu contador: emite cada comprobante por el **monto realmente cobrado**.

## 5. Pruebas automáticas

```bash
cd backend && npm install
npm test                                         # parser
TEST_DATABASE_URL=postgres://usuario:clave@localhost:5432/tienda_test npm test   # todo (BORRA esa base)
```

## Limitaciones a tener en cuenta

- Es un método **no oficial**: depende del texto de las notificaciones de Yape y de que el celular esté encendido. Para volumen alto, considera una pasarela oficial con Yape (Culqi, Niubiz, Izipay, Mercado Pago).
- Según Yape, el **código de seguridad** existe en yapeos entre personas naturales de Yape a Yape. Los pagos que llegan por interoperabilidad (Plin, bancos) pueden no traerlo; esos casos pasan por soporte.
- Capacidad: hasta `MAX_OFFSET_CENTS` (99) pedidos abiertos a la vez **por cada precio**. Si se llenan, la tienda pide esperar unos minutos en vez de arriesgar un duplicado.
- El descuento promedio es de pocos céntimos: el sistema elige entre los montos libres más cercanos al precio.
