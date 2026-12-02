import { Role } from "@/generated/prisma";
import { prisma } from "@/lib/db";

/**
 * Quién puede usar el cambio de usuario (ENABLE_DEV_USER_SWITCHER).
 *
 * Solo un ADMIN autenticado, o una sesión que un ADMIN abrió con el cambio: esa sesión lleva su id en
 * `Session.impersonatedBy` y se conserva al pasar de un usuario a otro. El ADMIN se relee de la BD en cada
 * cambio: si ya no existe, ya no es ADMIN o está baneado, la sesión deja de poder cambiar.
 */

/** Mensaje único para cualquier rechazo: no da pistas de si existe el usuario o qué falta. */
export const USER_SWITCH_NOT_AUTHORIZED = "No autorizado.";

export interface SwitchingAdmin {
  id: string;
  name: string;
  email: string;
  role: Role;
  activeNaveId: string | null;
}

export interface SwitchSessionRef {
  userId: string;
  impersonatedBy?: string | null;
}

interface BanState {
  banned: boolean | null;
  banExpires: Date | null;
}

/** Igual que better-auth: un baneo con fecha de fin ya pasada no cuenta. */
export function isBannedUser(user: BanState, now = new Date()): boolean {
  if (user.banned !== true) return false;
  return !user.banExpires || user.banExpires.getTime() > now.getTime();
}

/** El ADMIN pasa a cualquier usuario no-ADMIN activo, o vuelve a sí mismo; nunca a otro ADMIN. */
export function canSwitchTo(
  adminId: string,
  target: BanState & { id: string; role: Role },
  now = new Date(),
): boolean {
  if (isBannedUser(target, now)) return false;
  return target.id === adminId || target.role !== Role.ADMIN;
}

/** ADMIN que respalda esta sesión, o null si no puede cambiar de usuario. */
export async function resolveSwitchingAdmin(
  session: SwitchSessionRef | null | undefined,
): Promise<SwitchingAdmin | null> {
  if (!session?.userId) return null;
  const adminId = session.impersonatedBy || session.userId;

  const admin = await prisma.user.findUnique({
    where: { id: adminId },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      activeNaveId: true,
      banned: true,
      banExpires: true,
    },
  });
  if (!admin || admin.role !== Role.ADMIN || isBannedUser(admin)) return null;

  return {
    id: admin.id,
    name: admin.name,
    email: admin.email,
    role: admin.role,
    activeNaveId: admin.activeNaveId,
  };
}

/** Lee `impersonatedBy` de la sesión de better-auth (campo del plugin admin, fuera del tipo base). */
export function sessionImpersonatedBy(session: object): string | null {
  const value = (session as { impersonatedBy?: unknown }).impersonatedBy;
  return typeof value === "string" && value ? value : null;
}
