# Guía de uso

La ayuda detallada vive en la aplicación: **`/dashboard/ayuda`**. El contenido **depende del rol** (Operario, Jefe de producción o Administrador), lo indica en pantalla y explica pantallas, botones y flujos con el detalle operativo.

Abre **Operativa → Ayuda** para la guía completa. Este archivo es un resumen de referencia.

## Acceso

1. **Iniciar sesión** con Email y Contraseña → **Entrar**.
2. **Administrador**: **Selecciona tu nave** → **Entrar** (luego puedes usar **Todas** en el selector de Planning).
3. Aterrizaje: Operario → **Mis horas**; Jefe/Admin → **Resumen**.
4. **Cambiar usuario** (solo Administrador, si está activado): tras entrar con su contraseña, el menú de usuario
   permite pasar a un operario o jefe para fichar por él, y de ahí a otro o **Volver a** sí mismo. No aparece en
   la pantalla de inicio de sesión.

## Roles (menú)

| Rol | Ve |
| --- | --- |
| **Operario** | Fichaje, Mis horas, Notificaciones, Ayuda; Planning limitado (semana, persona, proyecto). |
| **Jefe** | Planning completo, Catálogo, Costes, Operativa. Sin Admin. |
| **Admin** | Todo lo del jefe + Naves, Usuarios, Trazabilidad, OT, Importar/exportar. Sin Mis horas en menú. |

## Planning (jefe / admin)

1. Admin: selector de nave en **Todas** (si hay nave filtrada, Generar/Publicar/Deshacer están deshabilitados).
2. **Resumen**: Alcance + Planificar desde → **Generar planning** (borrador, job async, **Avisos del planning**).
3. Revisar vistas; **Publicar**. Admin puede previsualizar con **+ borrador**.
4. **Deshacer** (bloqueado si hay registros de horas → usar **Regenerar**).
5. Estrategias globales y por proyecto (presets A tiempo / Equilibrado / Mínimo coste).

## Operario

- **Fichaje diario**: jornada y descansos.
- **Mis horas**: cola (Activa / Libre / Bloqueada), **Iniciar** / **Parar**, **Completar 1** / **Completar varias**, **Registro manual**, imprevistas. Primero salen las **retrasadas** (semanas pasadas sin terminar, con la fecha completa); si se replanifican, manda la planificación nueva. Bloqueos por precedencia o secado. **Completar varias** completa la tarea elegida y las siguientes de tu cola en la OT, sin tope fijo. En una OT con dos operarios basta con que uno (**responsable** o **apoyo**) dé la tarea por terminada: desaparece para ambos y se conservan las horas de los dos (si el otro tenía el timer en marcha, lo para y se guardan); en los procesos con «Firman todos» (preparación de chapas) firman todos los operarios de la OT: cada uno registra su cantidad y horas, la tarea se cierra al firmar todos. A cada uno le sale hasta que firma, aunque no tenga franja en el planning; si se cambia quién firma y ya han firmado todos, les vuelve a salir para cerrarla.

## Catálogo y personal

- **Proyectos** → lámparas (elementos o horas) → checkbox **Aprobada** para entrar al planning.
- **Elementos** / procesos: tiempos del catálogo. Cada proceso tiene una columna **Operarios** (1 o 2: cuántas personas planifica el sistema a la vez; solo afecta a tareas nuevas) y una casilla **Firman todos**: la tarea la dan por terminada todos los operarios de la OT (p. ej. preparación de chapas; con un solo operario se cierra normal). «Firman todos» se aplica también a las tareas pendientes ya creadas.
- **Personal**: Responsable vs Apoyo; horario; ausencias (regenerar planning tras cambios).

## Admin

Usuarios (+ canales Interna/Email/Push), naves, trazabilidad, OT, importar/exportar Excel.

Para FAQ y el detalle de cada botón, usa la ayuda in-app filtrada por tu rol.
