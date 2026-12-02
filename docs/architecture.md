# Arquitectura CoverDec MVP

## Visión general

Aplicación web monolito en **Next.js 16** (App Router) con **React Server Components** por defecto, **PostgreSQL** y **Prisma ORM**. La autenticación es **better-auth** (email/contraseña) con sesión en cookie. Validación con **Zod** y logs estructurados con **pino**.

## Multiempresa

Modelo **compartido**: un mismo equipo productivo atiende varias empresas del grupo. El aislamiento lógico se hace con `empresaId` en tablas transaccionales (`Project`, `Planning`, `TimeEntry`, `FactoryItem`, `ProductionOrder`, etc.). Personas, procesos, festivos y catálogo de bastidores son **globales**.

## Capas

1. **UI** (`src/app`): rutas públicas (`/login`) y área autenticada (`(dashboard)`). Shell con sidebar y navegación por semana.
2. **Server Actions** (`src/features/*/actions.ts`): mutaciones con `revalidatePath` tras cambios.
3. **Servicios de dominio** (`src/features/planning/service.ts`, importadores en `src/features/imports/`): orquestan Prisma y el motor de planning.
4. **Motor de planning** (`src/features/planning/engine/`): cliente HTTP al microservicio Python; tests en **Vitest** (greedy) y **pytest** (OR-Tools).

## Motor de planning (OR-Tools CP-SAT)

El reparto semanal usa un **microservicio Python** ([`services/planning-solver/`](services/planning-solver/)) con **OR-Tools CP-SAT** en modelo por **bloques contiguos** (un bloque opcional por tarea/operario; fin derivado del calendario). Restricciones duras: sin solapamiento en operario ni lámpara, precedencia por bastidor, **tiempos de secado** (`ProcessDefinition.waitHours`) y objetivo multi-criterio ponderado por [`PlanningPolicy`](prisma/schema.prisma) (panel **Estrategia** en el resumen).

### Objetivos y restricciones (qué mueve el plan)

| Concepto | Tipo | Efecto |
|----------|------|--------|
| `minWeekQuarter` (precalculado en Node) | Restricción dura (dominio) | La tarea no puede empezar antes del fin del predecesor (+ secado), incluyendo semanas anteriores. Se calcula en `load-engine-input.ts` / `prior-week-planning.ts`. |
| `canFragment=false` | Restricción dura | La tarea se asigna en un solo día y un solo operario. |
| `Project.deliveryDate` | Objetivo suave (`wLate`) | Penaliza acabar la lámpara después de la fecha de entrega del proyecto. |
| Precedencia por lámpara | Restricción dura | La tarea N+1 no empieza hasta que N esté totalmente asignada en la semana. |
| `waitHours` del proceso anterior | Restricción dura | Espera mínima entre procesos consecutivos (ej. 12 h tras imprimación). |
| Continuidad del operario | Restricción dura (`NoOverlap`) | Un operario no intercala tareas (sin patrones A→B→A). La siguiente tarea puede empezar en cualquier cuarto productivo libre (p. ej. 11:00 tras una de 3 h), no solo al inicio de mañana/tarde. |
| `wUnscheduled` | Objetivo suave (tier 0) | Minimizar horas pendientes sin asignar en la semana. |
| `wLaborCost` | Objetivo suave (tier 2) | Minimizar coste de horas normales y extra. |
| `wLoadBalance` / `wMove` | Objetivo suave (tier 2) | Equilibrar carga entre operarios / estabilidad vs plan anterior. |

El solver usa **prioridades por tiers** (cobertura ×10⁶, plazos ×10³, coste ×1) para que un peso no pise a otro por accidente. Los floats del panel se traducen en `_coerce_weights` dentro de `solve_week.py`.

El dominio de inicio de cada bloque se precalcula en un **catálogo por operario** (`WorkerPlacementCatalog` en `timeline.py`): todos los pares `(inicio, duración)` en cuartos de hora productivos, filtrados por tarea (`demand_q`, `minWeekQuarter`, `canFragment`). La compactación temporal (evitar huecos) es objetivo suave (`early_start`), no prohibición CP-SAT.

Los huecos «Libre» en el grid suelen ser capacidad que **no se puede usar** hasta que termine el proceso anterior de la misma lámpara (u otro operario), no necesariamente holgura ignorada por el optimizador.

La UI expone **Cumplir entregas** vs **Minimizar coste** (0–100), mapeados a pesos en [`policy-schema.ts`](src/features/planning/policy-schema.ts); el modo avanzado edita los pesos del solver directamente.

1. [`src/features/planning/service.ts`](src/features/planning/service.ts) carga datos con `loadSolverInput` y llama a `runPlanningEngine` (HTTP `POST /solve`).
2. [`services/planning-solver/app/model/solve_week.py`](services/planning-solver/app/model/solve_week.py) devuelve `PlanningAssignment` con `startSlot`/`endSlot` ya resueltos (una sola fase).
3. La persistencia en PostgreSQL ocurre en una transacción corta en Next.js (el solver corre fuera de la transacción).

Variable de entorno: `PLANNING_SOLVER_URL` (en Docker dev: `http://planning-solver:8000`; en host: `http://localhost:8000`).

El módulo greedy legado ([`scheduler.ts`](src/features/planning/engine/scheduler.ts)) permanece solo para tests de regresión en Node.

Reglas principales cubiertas por el motor: orden de tareas (entrega, prioridad, lámpara, `order` dentro de la lámpara), **precedencia por lámpara** (solo una tarea activa por bastidor; la siguiente empieza cuando la anterior queda totalmente asignada en la pasada), especialidad **responsable** (`primary`) frente a **apoyo** (`fallback`), tope de día laborable por persona, ausencias y festivos, partición de tareas largas en varios días.

## Proyectos, lámparas y tareas

- Cada **lámpara** tiene un **bastidor** (`frameTypeId`) fijado al crearla; no se puede cambiar (hay que borrar la lámpara y crear otra).
- Las **tareas** pertenecen siempre a una lámpara, en el **orden del bastidor** (`FrameTypeProcess.sequence` → `Task.order`). Se pueden añadir procesos extra al final.
- Al crear lámpara con bastidor y **Medida** (`surfaceM2`), se generan las tareas automáticamente.
- El **registro de horas** y el **planning** respetan la precedencia: no se puede imputar ni planificar un proceso si quedan horas pendientes en tareas anteriores de la misma lámpara.

Tests de referencia: [`src/features/planning/engine/__tests__/scheduler.test.ts`](src/features/planning/engine/__tests__/scheduler.test.ts).

## Planning: compromiso de horas

Lo pendiente de planificar de una tarea no se guarda, se calcula: **estimado − fichado − cubierto**. La regla de «cubierto» es una sola ([`planning-coverage.ts`](src/features/planning/planning-coverage.ts)) y la usan el motor, las validaciones de OT y de transporte, el recuento del horizonte, las imprevistas y Resumen y Por proyecto (pendiente, riesgo y, en Resumen, avance planificado y fin estimado: lo vencido sin hacer no cuenta; las pantallas aplican a todas las semanas el mismo criterio de borradores, «+ borrador» y rol):

- Solo cubre lo planificado **de hoy en adelante**. Lo vencido y no hecho vuelve a estar pendiente; únicamente lo descuentan los fichajes o completar la tarea.
- Lo de hoy cubre lo que falta por fichar hoy (plan de hoy − fichado hoy).
- Un tramo que hacen dos operarios a la vez cuenta una vez.
- Cuenta lo de cualquier semana que no se vaya a borrar (borrador o publicada); con horizonte de varias semanas, los borradores posteriores no cuentan.

**Varias semanas con semanas posteriores publicadas** (`startPlanningJobAction`): no es un error. La primera llamada no empieza nada y devuelve qué semanas publicadas (desde la primera semana que generará el job) volverían a borrador; al repetirla con `confirmPublishedWeeks` se guardan en el job (`PlanningJob.confirmedPublishedWeeks`) y se rehacen como los borradores: se borran en la misma transacción que escribe la primera semana, así que si algo falla todo queda como estaba, y los operarios elegidos se vuelven a aplicar. La confirmación solo cubre esas semanas: si al empezar el job, o antes de cada semana, hay otra publicada, falla sin tocar nada y hay que volver a generar.

«Hoy» es la fecha real de Madrid (`todayPlanningDate`), fijada una vez por job y la misma para todas sus semanas. Ese instante, y no «Planificar desde», es también el que cierra los fichajes abiertos. El job no coloca en el pasado: la primera semana se planifica desde la mayor de hoy y la fecha elegida, y con varias semanas se empieza en la primera con algún día laborable por delante.

**Regenerar** ([`replan-scope.ts`](src/features/planning/replan-scope.ts)) borra solo las filas **no manuales desde la fecha de corte**. Lo demás de la semana se **conserva tal cual** (lo pasado, lo que va de hoy a la fecha elegida y lo manual, fila a fila): no pasa por el solver; le llega como horas cubiertas, como franjas ocupadas (`busySlots`, fundidas por persona y día y recortadas a su horario disponible en [`person-availability.ts`](src/features/planning/person-availability.ts)) y como fin de los procesos anteriores. Manual es una imprevista u otro override; las franjas de una OT con operarios elegidos **no**: la elección vive en `WorkOrderExecutor` y se reaplica al generar, solo en lo regenerado. El borrado (y, con varias semanas, el de los borradores posteriores) va en la misma transacción que escribe lo nuevo: si el solver o una validación falla, no cambia nada. Esa transacción empieza comprobando que los plannings afectados siguen como al calcular (`assertWeekUnchanged`); si no, aborta y hay que volver a generar.

**Quién hace lo pendiente de una OT** ([`choose-owners.ts`](src/features/work-orders/choose-owners.ts)): una sola persona; el elegido a mano, si no quien más horas lleva en la OT (también en sus tareas completadas) y si no el último planificado, siempre que esté activo, sea de la nave, tenga la especialidad y hueco esa semana; si no, el siguiente. Que hayan trabajado varios es un aviso, no un error. El elegido a mano que no está disponible no se sustituye: lo suyo (y los procesos siguientes de la cadena) queda sin planificar, con aviso. Las tareas de dos operarios las reparte el solver. En una OT normal con dos elegidos, el apoyo copia las franjas del responsable; si así quedaría en dos sitios a la vez, la semana se resuelve otra vez reservando a los dos ([`pair-work-orders.ts`](src/features/planning/pair-work-orders.ts): la OT se pide como tarea de dos operarios con un proceso propio que solo tienen ellos) y vale si evita choques sin dejar más horas sin colocar; si no, aviso de quién falta y por qué. El tope de operarios por tarea y OT se comprueba al generar sobre **lo nuevo**; al publicar, día a día sobre lo no completado de hoy en adelante.

**Tarea sin nadie posible** ([`unstaffed-tasks.ts`](src/features/planning/unstaffed-tasks.ts)): antes de llamar al solver se quita lo que no tiene a nadie que pueda hacerlo esa semana (nadie de la nave con la especialidad, o los candidatos que miraría el solver ausentes o sin hueco), junto con los procesos siguientes de su cadena. Queda sin asignar con aviso y el resto se planifica; si no queda nada que colocar, error y el planning no cambia. Con varias semanas, el aviso solo sale si tampoco hay nadie en la última, y una semana que no puede colocar nada por eso se salta como una vacía (si es la primera, sus filas sustituibles dejan de contar y al final se rehace vacía); el error solo sale si no se coloca nada en ninguna semana del horizonte, y entonces todo queda intacto. Con «Esta semana» sigue siendo error.

Si se genera una semana futura y queda un proceso vencido con otro posterior de su cadena ya colocado antes, se avisa («regenera antes la semana en curso»).

## Auth y roles

Roles en `User.role`: `ADMIN`, `JEFE_PRODUCCION`, `OPERARIO`. La empresa activa está en `User.activeEmpresaId`; el cambio se hace vía `POST /api/empresa/switch`. El proxy (`src/proxy.ts`) redirige a `/login` si no hay cookie de sesión.

## Despliegue

Imagen **Docker** multi-stage con `output: "standalone"`. Al arrancar se ejecuta `prisma migrate deploy` antes de `node server.js`. Ver `docs/deploy.md`.

## Datos iniciales

`prisma/seed.ts` crea procesos, personas, festivos 2026, tres empresas y un usuario admin (`admin@coverdec.local` / `admin12345` en desarrollo). Los Excel de `docs/` se importan con scripts en `scripts/import-excels.ts`.
