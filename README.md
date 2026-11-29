# FitBot

Python script to automate your session bookings in [aimharder.com](http://aimharder.com) platform

## Usage

Having docker installed you only need to do the following command:

```bash
docker run --env-file .env --env-file .env.secrets pablobuenaposada/fitbot
```
Explanation about the fields:

`email`: self-explanatory

`password`: self-explanatory

`booking-goals`: expects a json where as keys you would use the day of the week as integer from 0 to 6 (Monday to Friday) and the value should be the time (HHMM) of the class and the name of the class or part of it.
Unfortunately this structure needs to be crazy escaped, but here's an example:

Mondays at 18:15 class name should contain ARIBAU
Wednesdays at 18:15 class name should contain ARIBAU
```python
{"0": {"time": "1815", "name": "ARIBAU"}, "2": {"time": "1815", "name": "ARIBAU"}}
```
which should be sent in this form:
```sh
'{"0":{"time":"1815","name":"ARIBAU"},"2":{"time":"1815","name":"ARIBAU"}}'
```

`box-name`: this is the sub-domain you will find in the url when accessing the booking list from a browser, something like _https://**lahuellacrossfit**.aimharder.com/schedule_

`box-id`: it's always the same one for your gym, you can find it inspecting the request made while booking a class from the browser:

<img src="https://raw.github.com/pablobuenaposada/fitbot/master/inspect.png" data-canonical-src="https://raw.github.com/pablobuenaposada/fitbot/master/inspect.png" height="300" />

`days-in-advance`: this is how many days in advance the script should try to book classes from, so for example, if this field is being run on a Monday and this field is set to 3 it's going to try book Thursday class from `booking_goals`

`family-id`: Optional. it's the id for the person who wants to book a class in case the account has more than one member. 
The value for this parameter can be found by inspecting the requests with the browser, as with the field `box-id`.

`proxy`: Optional. For the Python CLI, set the `PROXY` environment variable (for example, `socks5://ip:port`). Avoid passing proxy credentials as command-line arguments.

## Protected QStash scheduling API (Preview and Production)

The `POST /api/schedule` endpoint creates a one-off QStash message for a booking already present in `reservas.json`. It is available only on Vercel Preview and Production deployments and always requires the administrative bearer token. It can publish schedules while `DRY_RUN=false`; the booking execution mode is determined separately by `DRY_RUN` when `/api/book` runs.

Configure these environment variables separately for **Preview** and **Production** in Vercel:

- `FITBOT_ADMIN_TOKEN`: a long, random administrative bearer token. Use a strong value and keep it secret.
- `QSTASH_TOKEN`: QStash publishing token.
- `FITBOT_WEBHOOK_URL`: exact public URL of `/api/book` for that environment. Preview and Production must use their own deployment URLs.
- `VERCEL_AUTOMATION_BYPASS_SECRET`: required for protected Preview deployments. It is forwarded to QStash using `Upstash-Forward-x-vercel-protection-bypass`. Configure it for Production too if the Production deployment is protected by Vercel Authentication; otherwise it may be omitted there.

For **Production**, also configure the runtime variables used by `/api/book`: the appropriate AimHarder account credentials, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`, `UPSTASH_REDIS_REST_URL`, and `UPSTASH_REDIS_REST_TOKEN`. Keep `DRY_RUN=true` in both Preview and Production by default. Only change Production to `DRY_RUN=false` after a successful end-to-end simulation and explicit authorization to activate real bookings. Preview is forced to dry-run by the webhook code.

Example request (do not put real tokens in source control or chat):

```bash
curl --request POST "https://YOUR-PREVIEW-URL/api/schedule" \
  --header "Authorization: Bearer $FITBOT_ADMIN_TOKEN" \
  --header "Content-Type: application/json" \
  --data '{"date":"2026-11-06","opens_at":"2026-11-03T08:00:00","time":"08:00","name":"Strength Conditioning"}'
```

The endpoint checks that all four booking fields exactly match one entry in `reservas.json`, that the opening time is in the future and no more than seven days away, and that the deployment is Preview or Production. QStash schedules the signed webhook for that opening time and the endpoint returns its message ID. The response does not claim a dry-run/live mode: `/api/book` reads `DRY_RUN` when the message is delivered.

## AimHarder booking synchronization

### Optimización de consultas informativas

La sincronización de entrada comparte, **solo durante esa petición HTTP**, la
sesión de cada cuenta y las lecturas de un mismo día entre la comprobación de
reservas y la búsqueda de reservas externas. No se guardan respuestas de
AimHarder entre peticiones: un nuevo inicio de sesión consulta datos frescos.

Los cupos en tiempo real se reutilizan durante un máximo de 15 minutos dentro
de la pestaña actual (2 minutos cuando falló la consulta). La acción explícita
**Actualizar** omite esa caché y vuelve a consultar AimHarder. El cacheo no
afecta la ejecución de reservas, la verificación inmediata tras reservar ni
la reconciliación de resultados inciertos.

### Alertas por correo solo ante incidencias (optativas)

FitBot conserva el correo de confirmación que ya envía AimHarder: **no** envía
correos por reservas correctas. En Production, el reconciliador QStash de cada
cinco minutos revisa las reservas y envía, como máximo una vez por incidencia:

- `booking_failed`, `outcome_unconfirmed` y `booking_missed` recientes (24 horas).
- `schedule_failed` persistente cuando debía haberse publicado a QStash.

El envío utiliza la API HTTPS de Brevo, que permite verificar un remitente
individual sin comprar un dominio propio. Redis reclama cada incidencia para
evitar avisos repetidos y limita el envío a cinco mensajes por ejecución.
Si el correo falla, se puede reintentar sin alterar reservas. Ante un timeout
ambiguo, el proveedor podría haber aceptado el mensaje y excepcionalmente
podría recibirse un duplicado en el siguiente intento.
La lectura de las reservas y las notificaciones **nunca** hacen reintentos de
reservas de resultado desconocido. Preview y `DRY_RUN=true` no envían correos.

Para reservas `outcome_unconfirmed` recientes, el reconciliador comprueba de
forma conservadora si la clase exacta aparece reservada en AimHarder: espera
dos minutos, verifica **como máximo una por ejecución** y guarda en Redis una
marca que impide volver a consultar la misma reserva. Solo una confirmación
inequívoca (`bookState=1`) cambia el estado a `already_booked`; si no se puede
confirmar, se mantiene la incidencia y se envía el aviso habitual. No crea ni
reintenta reservas y no consulta reservas confirmadas. Las comprobaciones
fallidas tampoco se repiten automáticamente para proteger la cuota gratuita.

**Configuración necesaria en Vercel Production:**

1. Crear una cuenta Brevo y añadir/verificar una **dirección remitente** mediante
   el código enviado a ese buzón (no hace falta un dominio propio).
2. Crear una clave API v3 de Brevo y guardarla como `BREVO_API_KEY`, **Secret**
   de Production. No compartirla en chats ni subirla al repositorio.
3. Establecer `FITBOT_ALERT_FROM` con la dirección exacta que se verificó en
   Brevo (solo la dirección, sin `FitBot <...>`). Sin dominio autenticado,
   Brevo puede mostrar al destinatario una dirección técnica de remitente.
4. Establecer `FITBOT_ALERT_TO` como dirección de destino autorizada.
5. Generar un `CRON_SECRET` aleatorio como **Secret** de Production.
6. Volver a desplegar Production para que el runtime reciba las variables.

La tarea independiente `GET /api/reconcile` (con la autorización especial de
Vercel Cron) está registrada en `vercel.json` a
las 08:00 UTC diariamente. Vercel Cron envía `Authorization: Bearer CRON_SECRET`
y este endpoint comprueba el último latido de QStash guardado en Redis. Si la
reconciliación lleva más de 20 minutos sin funcionar, envía un aviso por cada
interrupción, sin depender del propio QStash. Sin las variables anteriores,
el sistema de correos no está activado. Nunca reutilizar contraseñas de
AimHarder como credenciales de correo.


### Programación anticipada del mes siguiente

El panel permite preparar reservas de todo el mes actual y del mes siguiente.
El inicio de la ventana de AimHarder sigue siendo **72 horas antes de cada clase**.
Para conservar el plan gratuito de QStash (máximo 7 días de espera), las
reservas lejanas se guardan en Redis con estado `pending_schedule`, sin publicar
todavía ningún mensaje QStash. El reconciliador periódico de **Production** las
publica cuando quedan menos de 6 días y 23 horas para su apertura, dejando una
hora de margen respecto al límite. Los registros `scheduled` ya publicados no
se vuelven a publicar; los `pending_schedule` siguen siendo editables y
cancelables, y la publicación usa el mismo mecanismo de reclamación atómica
e identificador de deduplicación que las reservas inmediatas.

**Requisito operativo:** debe existir y mantenerse activa una programación
recurrente de QStash que envíe `POST /api/reconcile` con el cuerpo
`{"task":"reconcile"}` a la URL estable de Production, con firma válida,
como mínimo una vez al día (preferiblemente cada hora). Esta tarea es esencial
para que las reservas pendientes se envíen a QStash sin abrir el panel. Se puede
comprobar con el inventario QStash del panel; su ausencia debe solucionarse
antes de confiar en reservas de fechas lejanas. Preview sigue siendo solo lectura.

Las reservas en Redis caducan a los 90 días: el horizonte actual (mes actual
y mes siguiente) permanece dentro de ese plazo.

The authenticated `GET /api/sync` endpoint runs when the dashboard session is opened (login or page reload). It checks future FitBot bookings already in a confirmed state against the corresponding AimHarder account.

- It uses each member's own AimHarder credentials and reads the class list for each booked date.
- A class is considered a match only when both its time and its complete name match (case-insensitive and whitespace-normalized). Partial matches and duplicate matches remain unverified.
- `bookState=1` confirms the booking. `bookState=0` or `null` is treated as no longer booked; FitBot changes only its own matching confirmed record to `cancelled`, retaining the history. No AimHarder cancellation request is sent.
- Missing classes, ambiguous matches, unknown states, unavailable credentials, and API errors remain unverified and are never treated as cancellations.
- Production may update its configured Redis database when AimHarder reports `bookState=0` or `null`; Preview is strictly read-only because the free Upstash tier permits only one database and Preview may share Production Redis.
- In Preview, dashboard sync may read FitBot records and AimHarder status but never changes booking records. The periodic reconciler exits before reading or writing Redis. Booking creation, editing, cancellation, one-off scheduling, history deletion, and queued booking webhook execution are blocked in Preview.
- Dashboard manual refresh does not trigger another AimHarder sync. The endpoint rejects `POST` and requires the administrative bearer token.

Preview can safely be used to inspect the shared dashboard and validate read-only AimHarder checks. It cannot be used to test booking mutations until a separate Redis database is configured. No changes to QStash schedules, credentials, or `DRY_RUN`.

## Google Calendar para Joan (opcional)

FitBot puede crear automáticamente un evento en un calendario de Google **solo para
Joan** después de que una reserva REAL termine con estado
`booking_confirmed` o `already_booked` en AimHarder. No crea eventos al
programar una reserva, en simulación, en Preview ni para Paula.

- **Título:** mismo nombre de la clase, excepto `Strength Conditioning`,
  que se presenta como `Strength & Conditioning`.
- **Lugar:** `Studio CrossFit`.
- **Inicio:** fecha y hora de la clase en `Europe/Madrid` (incluye horario de verano).
- **Duración:** 60 minutos por defecto, configurable (AimHarder no expone
  actualmente la duración en el registro de FitBot).
- **Color:** Salvia (`colorId=2`).
- **Aviso:** notificación emergente 30 minutos antes.
- Se utiliza un identificador de evento estable derivado del identificador
  interno de la reserva para evitar duplicados si se repite el envío.
- Google Calendar es opcional: un fallo al crear el evento **nunca revierte,
  repite ni modifica** la reserva de AimHarder. El fallo queda registrado en
  los logs de Vercel; no hay reintento automático de sincronización de
  Calendar en esta primera versión.
- No borra eventos si una reserva se cancela posteriormente; esa sincronización
  podría añadirse por separado.

### Activación segura

1. En un proyecto de Google Cloud controlado por Joan, habilitar **Google
   Calendar API** y crear una **cuenta de servicio** con una clave JSON.
2. En el Google Calendar de Joan, compartir el calendario de destino con el
   correo electrónico de la cuenta de servicio y darle permiso para modificar
   eventos. Puede ser un calendario secundario llamado «Studio CrossFit»,
   visible desde el calendario principal. No compartir el JSON ni la clave
   privada por GitHub o por el chat.
3. En **Vercel → FitBot → Settings → Environment Variables**, configurar en
   **Production únicamente**:
   - `GOOGLE_CALENDAR_ID`: ID del calendario compartido (no necesariamente
     el correo personal; en Google Calendar → Configuración → Integrar calendario).
   - `GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON`: contenido completo del JSON de
     la cuenta de servicio, guardado como secreto.
   - `GOOGLE_CALENDAR_EVENT_MINUTES` (opcional): duración (1 a 720; por
     defecto 60).
4. Volver a desplegar Production para que las funciones lean las variables.

**Nota:** La integración opera con una cuenta de servicio y con el calendario
que se le comparta expresamente. No se obtiene acceso permanente a Google
Calendar mediante un conector de la conversación de ChatGPT.

## Using env files

You can use env files for configuration and credentials instead of passing them directly on the command line:

### Setup

1. **Copy the example files:**
   ```bash
   cp .env.example .env
   cp .env.secrets.example .env.secrets
   ```

2. **Edit `.env`** with your gym configuration (box-name, box-id, booking-goals)

3. **Edit `.env.secrets`** with your credentials (email, password)

4. **Run:**
   ```bash
   docker run --env-file .env --env-file .env.secrets pablobuenaposada/fitbot
   ```

> **Security Note:** `.env.secrets` is gitignored to prevent accidentally committing credentials. Never commit this file.

## 🚨 Proxy note 🚨

It appears that AimHarder has started blocking connections by returning a 403 error based on the IP address location. If you are running this script from outside Spain, you may encounter these errors, which is why optional proxy support is available through the `PROXY` environment variable.

The United States seems to be heavily blocked (possibly only Azure IPs), so running this script from GitHub Actions will likely fail without a proxy. While this is not confirmed, it seems AimHarder doesn't like the use of automated scripts, especially when run for free via GitHub Actions 😀. If you choose this approach, ensure you use a proxy that is not blocked by AimHarder.

**Note:** Use free proxies at your own risk, as your credentials will be transmitted through them. Additionally avoid sharing the proxy you are using in here since AimHarder may block it.

## I'm a cheapo, can I run this without using my own infrastructure for free?

Yes, you can! By using GitHub Actions, you can run this script without needing your own infrastructure. It can also be configured to run automatically on a schedule. For details about potential connection blocks and proxy usage, refer to the previous section.

You can find an example of the GitHub Actions workflow in the [`.github/workflows/scheduled.yml`](.github/workflows/scheduled.yml) file.

Clone this repo, get a proxy (https://www.freeproxy.world/), add your secrets, edit the file to your needs and it should be ready to go.

Enjoy!
