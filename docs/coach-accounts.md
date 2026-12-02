# Cuentas de coaches: Clerk y Convex

El alcance activo es single-tenant: la única organización es `cpca-sports`.
El código multi-tenant no forma parte del cierre de este flujo.

## Límites y fuentes de verdad

Clerk mantiene identidades, credenciales y roles externos. Convex conserva su
réplica y autoriza este flujo con usuarios activos y membresías actuales, no con
los roles de un JWT todavía sin renovar. El webhook replica datos; no normaliza
roles escribiendo de vuelta a Clerk.

- `convex/lib/clerkProfile.ts`: lectura canónica y adaptación de recursos Clerk.
- `convex/clerkSync.ts`: revisiones por usuario o pareja organización/usuario.
  Una lectura nueva invalida las respuestas anteriores todavía en vuelo. No se
  elimina la revisión al revocar una membresía.
- `convex/users.ts`: aplica perfil y rol single-tenant en la misma transacción.
- `convex/lib/accountJobs.ts`: validadores compartidos y tiempos de recuperación.

## Alta

1. `coachAccountCreations.begin` autoriza y valida la asignación antes de
   persistir un intento, sin contraseña ni imagen.
2. La acción crea la cuenta con `externalId = cpca-coach:<creationId>`, configura
   foto/estado/membresía y vuelve a leer el perfil actual.
3. `coaches.provision` comprueba la revisión, crea el coach y retira el intento
   en una misma transacción. Una sincronización concurrente puede obligar a
   repetir esa lectura, nunca a crear otra identidad.
4. Ante un error se busca **el externalId propio**, no una cuenta por email.
   Incluso un error de duplicado puede proceder de un reintento del SDK después
   de una creación ya confirmada en Clerk.
5. Si existe la identidad sin coach, se delega su limpieza al mecanismo de
   borrado. Si el resultado sigue siendo ambiguo, el intento se conserva y se
   consulta con backoff, hasta una consulta por hora; no se descarta por no
   encontrar inmediatamente la cuenta.

Un intento ambiguo puede requerir revisar Clerk y los registros de Convex si
persisten fallos del proveedor. Las contraseñas nunca forman parte del trabajo
persistente y no se reproducen desde una recuperación.

## Escrituras de cuenta y borrado

`clerkAccountChanges` reserva una identidad antes de editar perfil, contraseña,
estado o rol. `coachAccountDeletions` comprueba esa reserva antes de iniciar un
borrado, y la reserva comprueba que no haya un borrado pendiente. Convex hace
ambas comprobaciones transaccionalmente; no son comprobaciones previas en una
acción seguidas de una escritura independiente.

El cambio de rol conserva su intención para poder reconciliar una respuesta
perdida. Las demás recuperaciones consultan el estado real: no reproducen
credenciales ni repiten a ciegas un formulario. El borrado desde administración
de miembros utiliza el mismo mecanismo si la identidad pertenece a un coach.
La escritura final de aprovisionamiento comprueba también esa reserva, para que
un usuario todavía sin coach no se convierta en coach durante su borrado.

### Cambios de correo

Se utiliza `primary: true` de `createEmailAddress` o `updateEmailAddress` para
verificar y establecer la dirección principal en una sola llamada a Clerk.
No se crea primero una dirección verificada secundaria para promoverla con otra
llamada.

Antes del cambio se guarda `emailChange` en el trabajo de cuenta existente. Si
la dirección solicitada es la principal al consultar Clerk, la recuperación
elimina la principal anterior, comprobando que todavía pertenece al usuario y
que no sea la principal actual. Un fallo de limpieza conserva el trabajo para
reintentar; no se da por terminado solo por haber sincronizado el email visible.
Las direcciones secundarias ajenas a ese cambio se conservan.

Esto evita nuevos restos de cambios fallidos. No permite identificar de forma
segura qué direcciones secundarias antiguas son legítimas: si hubo fallos de
correo en producción antes de esta corrección, deben revisarse en Clerk, no
eliminarse indiscriminadamente.

`users.getById` comprueba el mismo usuario activo que las demás consultas
protegidas. `users.me` sigue disponible para consultar el propio estado durante
el bloqueo o la sincronización.

Antes de contactar con Clerk se programa recuperación. Una ejecución que no
termine se recupera a los **31 minutos**, después del límite de **30 minutos**
del runtime Convex. Un fallo ya devuelto por la API usa backoff. El intento y su
reserva se comprueban antes de finalizar; una recuperación no solapa una
ejecución de borrado todavía en curso.

Si Clerk muestra que la cuenta pasó a ser privilegiada o compartida, se cancela
el borrado, no se reintenta. Se conserva el bloqueo de acceso mientras otro
trabajo sincroniza de nuevo perfil y membresía. Solo al terminar se libera la
cuenta. El perfil muestra un aviso de cancelación; un fallo temporal de esa
sincronización reintenta **la sincronización**, nunca el borrado rechazado.

La reserva coordina las rutas y acciones propias, no cambios directos en el
Dashboard o la API de Clerk. `deleteUser(userId)` no admite una versión esperada
y Clerk y Convex no comparten una transacción; no deben modificarse privilegios
directamente en Clerk mientras se borra una cuenta.

## Correo de alta: comportamiento actual y opción nativa

El alta actual llama a `users.createUser`, pero no solicita un correo de
bienvenida. No llama a `invitations.createInvitation` ni hay un proveedor de
correo transaccional en el repositorio. La sincronización del webhook tampoco
envía esa notificación.

Clerk sí envía el correo al crear una invitación (`notify` es `true` por
defecto), sujeto a que la plantilla esté configurada para entrega por Clerk.
Ya usamos esa API en `app/api/organizations/[tenant]/invitations/route.ts`.
Para reutilizarla correctamente con coaches, la invitación debe preceder a la
creación de la cuenta: el coach recibe el enlace, completa el registro y elige
su contraseña; después se confirma la asignación de programa y puesto guardada
por el administrador.

Eso cambia el contrato del formulario actual, que pide una contraseña al
administrador y crea una cuenta inmediatamente. No se cambia implícitamente en
esta corrección ni se añade una invitación con `ignoreExisting` para simular
un aviso sobre una cuenta ya creada. No deben enviarse contraseñas por correo
ni guardarse en metadata.

## Validación y despliegue

Pruebas de regresión: `convex/coachAccounts.test.ts`, `convex/http.test.ts`,
`components/sections/shell/coaches/coach-dialog.test.tsx`,
`components/sections/shell/coaches/coach-detail.test.tsx` y
`hooks/use-is-admin.test.ts`. Se simulan llamadas solapadas, respuestas perdidas,
reintentos y actualizaciones reactivas; no sustituyen una prueba con Clerk real.

Ejecutar `pnpm test`, `pnpm lint`, `pnpm exec tsc --noEmit --incremental false` y
`pnpm build`. El lint habitual no incluye `hooks/`; comprobarlo también con
`pnpm exec eslint hooks/use-is-admin.ts hooks/use-is-admin.test.ts`.

Las correcciones de recuperación de este hilo requieren tablas de trabajo y
campos opcionales compatibles con datos antiguos. Esta revisión reutiliza
`clerkAccountChanges` y añade únicamente su campo opcional `emailChange`.
Requiere desplegar backend y frontend coordinadamente: el frontend anterior
todavía dependía de la normalización de metadata que deja de hacer el webhook.
Ejecutar `convex codegen` en el entorno con `CONVEX_DEPLOYMENT` configurado y
validar alta, cambio de contraseña, revocación y borrado en staging antes de
cerrar la validación de integración.

Referencias oficiales:
[acciones](https://docs.convex.dev/functions/actions),
[programación](https://docs.convex.dev/scheduling/scheduled-functions),
[límites de ejecución](https://docs.convex.dev/production/state/limits),
[externalId y búsqueda](https://clerk.com/docs/reference/backend/user/get-user-list),
[merge de metadata](https://clerk.com/docs/reference/backend/user/update-user-metadata),
[firma de deleteUser](https://clerk.com/docs/reference/backend/user/delete-user),
[crear y establecer el email principal](https://clerk.com/docs/reference/backend/email-addresses/create-email-address),
[actualizar el email principal](https://clerk.com/docs/reference/backend/email-addresses/update-email-address),
[invitaciones y envío](https://clerk.com/docs/reference/backend/invitations/create-invitation).
