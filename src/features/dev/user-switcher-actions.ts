"use server";

import { z } from "zod";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import type { ActionResult } from "@/lib/action-result";
import { auth } from "@/lib/auth";
import { setAuditRequestContext } from "@/lib/audit/request-context";
import type { AuditEventInput, AuditRequestMeta } from "@/lib/audit/types";
import { getDefaultDashboardPath } from "@/lib/dashboard-path";
import { prisma } from "@/lib/db";
import { assertDevUserSwitcherEnabled } from "@/lib/dev-user-switcher";
import { childLogger } from "@/lib/logger";
import { runServerAction } from "@/lib/server-action";
import {
  USER_SWITCH_NOT_AUTHORIZED,
  resolveSwitchingAdmin,
  sessionImpersonatedBy,
} from "@/lib/user-switch-authority";

const log = childLogger({ module: "dev.user-switcher" });

function revalidateDashboardPaths() {
  revalidatePath("/dashboard", "layout");
  revalidatePath("/login");
}

function requestMeta(hdrs: Headers): AuditRequestMeta {
  return {
    ipAddress:
      hdrs.get("x-forwarded-for")?.split(",")[0]?.trim()
      ?? hdrs.get("x-real-ip")
      ?? null,
    userAgent: hdrs.get("user-agent"),
  };
}

const switchDevUserSchema = z.object({
  userId: z.string().min(1),
});

/**
 * Cambia la sesión a otro usuario. Solo para un ADMIN o una sesión abierta por un ADMIN con este cambio;
 * el endpoint del plugin (/api/auth/dev/switch-user) vuelve a comprobarlo todo.
 */
export async function switchDevUser(
  input: z.infer<typeof switchDevUserSchema>,
): Promise<ActionResult<{ path: string }>> {
  let audit: Partial<AuditEventInput> = {};
  return runServerAction(
    "dev.userSwitch",
    async () => {
      assertDevUserSwitcherEnabled();
      const { userId } = switchDevUserSchema.parse(input);

      const hdrs = await headers();
      const request = requestMeta(hdrs);
      // Sesión leída de la BD (no de la caché de cookie): un ADMIN recién baneado no debe colarse.
      const current = await auth.api.getSession({
        headers: hdrs,
        query: { disableCookieCache: true },
      });
      const currentUser = current
        ? await prisma.user.findUnique({
            where: { id: current.user.id },
            select: { id: true, name: true, email: true, role: true, activeNaveId: true },
          })
        : null;
      if (currentUser) {
        // Si se rechaza, el fallo queda auditado a nombre de quien lo intentó.
        setAuditRequestContext({
          actor: {
            userId: currentUser.id,
            role: currentUser.role,
            name: currentUser.name,
            email: currentUser.email,
            naveId: currentUser.activeNaveId,
          },
          request,
        });
      }

      const admin = await resolveSwitchingAdmin(
        current
          ? { userId: current.user.id, impersonatedBy: sessionImpersonatedBy(current.session) }
          : null,
      );
      if (!admin) throw new Error(USER_SWITCH_NOT_AUTHORIZED);

      const result = await auth.api.devSwitchUser({
        body: { userId },
        headers: hdrs,
      });

      const target = await prisma.user.findUnique({
        where: { id: result.userId },
        select: { id: true, name: true, role: true },
      });
      if (!target) throw new Error(USER_SWITCH_NOT_AUTHORIZED);

      // Quien cambia es el ADMIN: la auditoría va a su nombre y el destino queda como entidad.
      setAuditRequestContext({
        actor: {
          userId: admin.id,
          role: admin.role,
          name: admin.name,
          email: admin.email,
          naveId: admin.activeNaveId,
        },
        request,
      });
      audit = {
        category: "auth",
        summary: `Cambio de usuario → ${target.name} (por ${admin.name})`,
        entityType: "User",
        entityId: target.id,
        metadata: {
          previousUserId: result.previousUserId,
          targetUserId: target.id,
          targetRole: target.role,
          impersonatedBy: admin.id,
        },
      };

      log.info(
        {
          previousUserId: result.previousUserId,
          targetUserId: target.id,
          targetRole: target.role,
          impersonatedBy: admin.id,
        },
        "user switch",
      );

      revalidateDashboardPaths();

      return { path: getDefaultDashboardPath(target.role) };
    },
    () => audit,
  );
}
