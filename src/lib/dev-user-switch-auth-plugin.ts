import { createAuthEndpoint, APIError, sensitiveSessionMiddleware } from "better-auth/api";
import { deleteSessionCookie, setSessionCookie } from "better-auth/cookies";
import type { BetterAuthPlugin } from "better-auth";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { isDevUserSwitcherEnabled } from "@/lib/dev-user-switcher";
import { childLogger } from "@/lib/logger";
import {
  USER_SWITCH_NOT_AUTHORIZED,
  canSwitchTo,
  resolveSwitchingAdmin,
  sessionImpersonatedBy,
} from "@/lib/user-switch-authority";

const log = childLogger({ module: "dev.user-switch-plugin" });

const devSwitchUserBodySchema = z.object({
  userId: z.string().min(1),
});

function forbidden(): APIError {
  return APIError.from("FORBIDDEN", {
    code: "FORBIDDEN",
    message: USER_SWITCH_NOT_AUTHORIZED,
  });
}

/**
 * Cambio de usuario sin contraseña (ENABLE_DEV_USER_SWITCHER) para que un ADMIN fiche por los operarios.
 *
 * POST /api/auth/dev/switch-user. Sin sesión válida (leída de la BD, no de la caché de cookie): 401.
 * Con sesión que no es de un ADMIN ni abierta por un ADMIN, variable apagada o destino no permitido: 403,
 * siempre con el mismo mensaje. La sesión nueva lleva en `impersonatedBy` al ADMIN original, salvo
 * cuando el ADMIN vuelve a sí mismo.
 */
export function devUserSwitchAuthPlugin() {
  return {
    id: "dev-user-switch",
    endpoints: {
      devSwitchUser: createAuthEndpoint(
        "/dev/switch-user",
        {
          method: "POST",
          body: devSwitchUserBodySchema,
          requireHeaders: true,
          use: [sensitiveSessionMiddleware],
        },
        async (ctx) => {
          if (!isDevUserSwitcherEnabled()) throw forbidden();

          const current = ctx.context.session;
          const previousUserId = current.user.id;
          const admin = await resolveSwitchingAdmin({
            userId: previousUserId,
            impersonatedBy: sessionImpersonatedBy(current.session),
          });
          if (!admin) {
            log.warn({ userId: previousUserId }, "user switch rejected: session not backed by an ADMIN");
            throw forbidden();
          }

          const target = await prisma.user.findUnique({
            where: { id: ctx.body.userId },
            select: { id: true, role: true, banned: true, banExpires: true },
          });
          if (!target || !canSwitchTo(admin.id, target)) {
            log.warn({ adminId: admin.id }, "user switch rejected: target not allowed");
            throw forbidden();
          }

          const targetUser = await ctx.context.internalAdapter.findUserById(target.id);
          if (!targetUser) throw forbidden();

          const impersonatedBy = target.id === admin.id ? null : admin.id;
          const session = await ctx.context.internalAdapter.createSession(
            target.id,
            false,
            impersonatedBy ? { impersonatedBy } : undefined,
          );
          if (!session) {
            throw APIError.from("INTERNAL_SERVER_ERROR", {
              code: "FAILED_TO_CREATE_SESSION",
              message: "No se pudo iniciar sesión.",
            });
          }

          try {
            await ctx.context.internalAdapter.deleteSession(current.session.token);
          } catch (err) {
            log.warn({ err }, "user switch: previous session already gone");
          }
          deleteSessionCookie(ctx);
          await setSessionCookie(ctx, { session, user: targetUser });

          return ctx.json({
            previousUserId,
            userId: target.id,
            impersonatedBy,
          });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
