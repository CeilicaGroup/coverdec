import { headers } from "next/headers";
import { Role } from "@/generated/prisma";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isDevUserSwitcherEnabled } from "@/lib/dev-user-switcher";
import {
  canSwitchTo,
  resolveSwitchingAdmin,
  sessionImpersonatedBy,
} from "@/lib/user-switch-authority";

// Lectura solo para Server Components (layout del dashboard): fuera del módulo "use server"
// para no exponerla como endpoint ni auditarla en cada render.

const ROLE_ORDER: Record<Role, number> = {
  [Role.ADMIN]: 0,
  [Role.JEFE_PRODUCCION]: 1,
  [Role.OPERARIO]: 2,
};

export interface DevSwitcherUserRow {
  id: string;
  name: string;
  email: string;
  role: Role;
  iniciales: string | null;
}

export interface DevSwitcherState {
  /** Usuarios a los que se puede pasar: los no-ADMIN activos y el ADMIN original. */
  users: DevSwitcherUserRow[];
  /** ADMIN que respalda la sesión (él mismo, o quien abrió la sesión del operario). */
  originalAdmin: { id: string; name: string };
}

/**
 * Datos del conmutador de usuario para la sesión actual, o null si no le corresponde:
 * variable apagada, sin sesión, o sesión que no es de un ADMIN ni abierta por un ADMIN.
 */
export async function getDevSwitcherState(): Promise<DevSwitcherState | null> {
  if (!isDevUserSwitcherEnabled()) return null;

  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return null;
  const admin = await resolveSwitchingAdmin({
    userId: session.user.id,
    impersonatedBy: sessionImpersonatedBy(session.session),
  });
  if (!admin) return null;

  const users = await prisma.user.findMany({
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      banned: true,
      banExpires: true,
      person: { select: { iniciales: true } },
    },
    orderBy: [{ name: "asc" }],
  });

  const now = new Date();
  return {
    originalAdmin: { id: admin.id, name: admin.name },
    users: users
      .filter((user) => canSwitchTo(admin.id, user, now))
      .map((user) => ({
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        iniciales: user.person?.iniciales ?? null,
      }))
      .sort((a, b) => {
        const roleDiff = ROLE_ORDER[a.role] - ROLE_ORDER[b.role];
        if (roleDiff !== 0) return roleDiff;
        return a.name.localeCompare(b.name, "es");
      }),
  };
}
