import { isValidElement, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditOutcome, Role } from "@/generated/prisma";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import {
  buildWorld,
  expectFail,
  loginAs,
  requestHeaders,
  resetSession,
  unwrap,
  useSessionFrom,
  type World,
} from "@/test/integration/world";
import { switchDevUser } from "@/features/dev/user-switcher-actions";
import { getDevSwitcherState } from "@/features/dev/user-switcher-queries";
import LoginPage from "@/app/(auth)/login/page";

/**
 * Cambio de usuario (ENABLE_DEV_USER_SWITCHER): solo un ADMIN autenticado, o una sesión que un ADMIN
 * abrió con el cambio (Session.impersonatedBy), puede pasar a otro usuario. Se prueba la server action
 * y el endpoint HTTP del plugin de better-auth (/api/auth/dev/switch-user), que es el punto más bajo.
 */

const NOT_AUTHORIZED = "No autorizado.";

/** POST real al handler de better-auth, con la cookie de la sesión actual (si hay). */
async function switchViaHttp(userId: string): Promise<Response> {
  const headers = requestHeaders();
  headers.set("content-type", "application/json");
  headers.set("origin", "http://localhost:3000");
  return auth.handler(
    new Request("http://localhost:3000/api/auth/dev/switch-user", {
      method: "POST",
      headers,
      body: JSON.stringify({ userId }),
    }),
  );
}

async function sessionsOf(userId: string) {
  return prisma.session.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });
}

/** La auditoría se escribe con `void`: espera a que aparezca la fila. */
/** Solo las de esta prueba: la auditoría se escribe en segundo plano y la de la anterior puede llegar tarde. */
async function auditRows(outcome: AuditOutcome, count: number, actorUserId: string) {
  for (let i = 0; i < 50; i++) {
    const rows = await prisma.auditLog.findMany({
      where: { action: "dev.userSwitch", outcome, actorUserId },
      orderBy: { createdAt: "asc" },
    });
    if (rows.length >= count) return rows;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`esperaba ${count} filas de auditoría ${outcome}`);
}

/** Expande los Server Components async y recoge todos los textos/valores de props del árbol. */
async function collectStrings(node: unknown, out: string[] = []): Promise<string[]> {
  if (node == null || typeof node === "boolean" || typeof node === "function") return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) await collectStrings(child, out);
    return out;
  }
  if (isValidElement(node)) {
    const { type, props } = node as ReactElement<Record<string, unknown>>;
    if (typeof type === "function" && type.constructor.name === "AsyncFunction") {
      const rendered = await (type as (p: unknown) => Promise<unknown>)(props);
      return collectStrings(rendered, out);
    }
    return collectStrings(props, out);
  }
  if (typeof node === "object") {
    for (const value of Object.values(node as Record<string, unknown>)) {
      await collectStrings(value, out);
    }
  }
  return out;
}

let world: World;

beforeEach(async () => {
  vi.stubEnv("ENABLE_DEV_USER_SWITCHER", "true");
  world = await buildWorld();
  // El alta (signUpEmail) deja una sesión por usuario: fuera, para contar solo las de cada prueba.
  await prisma.session.deleteMany();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("sin sesión", () => {
  it("la acción rechaza y no abre ninguna sesión", async () => {
    resetSession();
    expect(expectFail(await switchDevUser({ userId: world.users.admin.id }))).toBe(NOT_AUTHORIZED);
    expect(await sessionsOf(world.users.admin.id)).toHaveLength(0);
  });

  it("el endpoint HTTP del plugin responde 401 sin pistas ni cookie de sesión", async () => {
    resetSession();
    const res = await switchViaHttp(world.users.admin.id);
    expect(res.status).toBe(401);
    const body = await res.text();
    expect(body).not.toContain(world.users.admin.id);
    expect(body).not.toContain(world.users.admin.email);
    expect(res.headers.getSetCookie().join(";")).not.toMatch(/session_token=[^;]+/);
    expect(await sessionsOf(world.users.admin.id)).toHaveLength(0);
  });
});

describe("sesión que no es de ADMIN", () => {
  it("un OPERARIO no puede cambiar (acción ni HTTP), ni a un ADMIN ni a otro operario", async () => {
    await loginAs(world.users.ana.email);
    expect(expectFail(await switchDevUser({ userId: world.users.admin.id }))).toBe(NOT_AUTHORIZED);
    expect(expectFail(await switchDevUser({ userId: world.users.bea.id }))).toBe(NOT_AUTHORIZED);

    const res = await switchViaHttp(world.users.admin.id);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(world.users.admin.email);

    expect(await sessionsOf(world.users.admin.id)).toHaveLength(0);
    expect(await sessionsOf(world.users.bea.id)).toHaveLength(0);
    // La sesión propia del operario sigue viva: el rechazo no la toca.
    expect(await sessionsOf(world.users.ana.id)).toHaveLength(1);
  });

  it("un JEFE_PRODUCCION tampoco puede cambiar", async () => {
    await loginAs(world.users.jefe.email);
    expect(expectFail(await switchDevUser({ userId: world.users.ana.id }))).toBe(NOT_AUTHORIZED);
    expect((await switchViaHttp(world.users.ana.id)).status).toBe(403);
    expect(await sessionsOf(world.users.ana.id)).toHaveLength(0);
  });
});

describe("ADMIN", () => {
  it("cambia a un operario: sesión nueva con impersonatedBy = ADMIN y la del ADMIN se cierra", async () => {
    await loginAs(world.users.admin.email);
    const result = unwrap(await switchDevUser({ userId: world.users.ana.id }));
    expect(result.path).toBeTruthy();

    const anaSessions = await sessionsOf(world.users.ana.id);
    expect(anaSessions).toHaveLength(1);
    expect(anaSessions[0]!.impersonatedBy).toBe(world.users.admin.id);
    expect(await sessionsOf(world.users.admin.id)).toHaveLength(0);
  });

  it("la auditoría guarda al ADMIN que cambia (impersonatedBy) y al usuario destino", async () => {
    await loginAs(world.users.admin.email);
    unwrap(await switchDevUser({ userId: world.users.ana.id }));

    const [row] = await auditRows(AuditOutcome.SUCCESS, 1, world.users.admin.id);
    expect(row!.actorUserId).toBe(world.users.admin.id);
    expect(row!.actorRole).toBe(Role.ADMIN);
    expect(row!.entityType).toBe("User");
    expect(row!.entityId).toBe(world.users.ana.id);
    expect(row!.metadata).toMatchObject({
      previousUserId: world.users.admin.id,
      targetUserId: world.users.ana.id,
      targetRole: Role.OPERARIO,
      impersonatedBy: world.users.admin.id,
    });
  });

  it("un intento rechazado queda auditado como fallo con quien lo intentó", async () => {
    await loginAs(world.users.ana.email);
    expectFail(await switchDevUser({ userId: world.users.admin.id }));
    const [row] = await auditRows(AuditOutcome.FAILURE, 1, world.users.ana.id);
    expect(row!.actorUserId).toBe(world.users.ana.id);
  });

  it("desde la sesión del operario pasa a otro operario y vuelve al ADMIN", async () => {
    await loginAs(world.users.admin.email);

    // ADMIN → Ana por HTTP (seguimos con la cookie nueva).
    const toAna = await switchViaHttp(world.users.ana.id);
    expect(toAna.status).toBe(200);
    useSessionFrom(toAna);

    // Ana (hecha por el ADMIN) → Bea por la acción: se conserva el ADMIN original.
    unwrap(await switchDevUser({ userId: world.users.bea.id }));
    const beaSessions = await sessionsOf(world.users.bea.id);
    expect(beaSessions).toHaveLength(1);
    expect(beaSessions[0]!.impersonatedBy).toBe(world.users.admin.id);
    expect(await sessionsOf(world.users.ana.id)).toHaveLength(0);

    // La cookie de Ana ya no vale: su sesión se cerró con el cambio.
    expect((await switchViaHttp(world.users.carl.id)).status).toBe(401);

    // Todo por HTTP: ADMIN → Ana → Bea → de vuelta al ADMIN (sesión normal, sin impersonatedBy).
    await prisma.session.deleteMany();
    await loginAs(world.users.admin.email);
    useSessionFrom(await switchViaHttp(world.users.ana.id));
    const toBea = await switchViaHttp(world.users.bea.id);
    expect(toBea.status).toBe(200);
    useSessionFrom(toBea);
    const back = await switchViaHttp(world.users.admin.id);
    expect(back.status).toBe(200);
    useSessionFrom(back);

    const adminSessions = await sessionsOf(world.users.admin.id);
    expect(adminSessions).toHaveLength(1);
    expect(adminSessions[0]!.impersonatedBy).toBeNull();

    // Ya como ADMIN de nuevo, puede volver a cambiar.
    unwrap(await switchDevUser({ userId: world.users.carl.id }));
    expect((await sessionsOf(world.users.carl.id))[0]!.impersonatedBy).toBe(world.users.admin.id);
  });

  it("no puede pasar a otro ADMIN, ni directamente ni desde una sesión de operario", async () => {
    const other = await prisma.user.create({
      data: { id: "otro-admin", email: "otro@test.local", name: "Otro Admin", role: Role.ADMIN },
    });

    await loginAs(world.users.admin.email);
    expect(expectFail(await switchDevUser({ userId: other.id }))).toBe(NOT_AUTHORIZED);
    expect((await switchViaHttp(other.id)).status).toBe(403);

    const toAna = await switchViaHttp(world.users.ana.id);
    useSessionFrom(toAna);
    expect(expectFail(await switchDevUser({ userId: other.id }))).toBe(NOT_AUTHORIZED);
    expect(await sessionsOf(other.id)).toHaveLength(0);
  });

  it("no puede pasar a un usuario baneado ni a uno que no existe", async () => {
    await prisma.user.update({ where: { id: world.users.bea.id }, data: { banned: true } });
    await loginAs(world.users.admin.email);
    expect(expectFail(await switchDevUser({ userId: world.users.bea.id }))).toBe(NOT_AUTHORIZED);
    expect(expectFail(await switchDevUser({ userId: "no-existe" }))).toBe(NOT_AUTHORIZED);
    expect(await sessionsOf(world.users.bea.id)).toHaveLength(0);
    // El rechazo no cierra la sesión del ADMIN.
    expect(await sessionsOf(world.users.admin.id)).toHaveLength(1);
  });
});

describe("el ADMIN original deja de valer después del cambio", () => {
  async function asAnaOnBehalfOfAdmin() {
    await loginAs(world.users.admin.email);
    const res = await switchViaHttp(world.users.ana.id);
    expect(res.status).toBe(200);
    useSessionFrom(res);
  }

  it("ADMIN baneado: la sesión del operario ya no puede cambiar", async () => {
    await asAnaOnBehalfOfAdmin();
    await prisma.user.update({ where: { id: world.users.admin.id }, data: { banned: true } });

    expect(expectFail(await switchDevUser({ userId: world.users.bea.id }))).toBe(NOT_AUTHORIZED);
    expect((await switchViaHttp(world.users.admin.id)).status).toBe(403);
    expect(await sessionsOf(world.users.bea.id)).toHaveLength(0);
    expect(await sessionsOf(world.users.admin.id)).toHaveLength(0);
  });

  it("ADMIN degradado a JEFE_PRODUCCION: la sesión del operario ya no puede cambiar", async () => {
    await asAnaOnBehalfOfAdmin();
    await prisma.user.update({
      where: { id: world.users.admin.id },
      data: { role: Role.JEFE_PRODUCCION },
    });

    expect(expectFail(await switchDevUser({ userId: world.users.bea.id }))).toBe(NOT_AUTHORIZED);
    expect((await switchViaHttp(world.users.bea.id)).status).toBe(403);
    expect(await sessionsOf(world.users.bea.id)).toHaveLength(0);
  });

  it("ADMIN borrado: la sesión del operario ya no puede cambiar", async () => {
    await asAnaOnBehalfOfAdmin();
    await prisma.user.delete({ where: { id: world.users.admin.id } });
    expect((await switchViaHttp(world.users.bea.id)).status).toBe(403);
  });

  it("una sesión con impersonatedBy de alguien que no es ADMIN no autoriza nada", async () => {
    // Forma que la app no produce, pero el control no debe fiarse de que exista impersonatedBy.
    await loginAs(world.users.ana.email);
    await prisma.session.updateMany({
      where: { userId: world.users.ana.id },
      data: { impersonatedBy: world.users.jefe.id },
    });
    expect(expectFail(await switchDevUser({ userId: world.users.bea.id }))).toBe(NOT_AUTHORIZED);
    expect((await switchViaHttp(world.users.bea.id)).status).toBe(403);
  });
});

describe("variable apagada", () => {
  it("ni siquiera un ADMIN puede cambiar (acción ni HTTP)", async () => {
    vi.stubEnv("ENABLE_DEV_USER_SWITCHER", "");
    await loginAs(world.users.admin.email);
    expect(expectFail(await switchDevUser({ userId: world.users.ana.id }))).toBe(
      "El conmutador de usuario no está disponible.",
    );
    expect((await switchViaHttp(world.users.ana.id)).status).toBe(403);
    expect(await sessionsOf(world.users.ana.id)).toHaveLength(0);
    expect(await getDevSwitcherState()).toBeNull();
  });
});

describe("lista de usuarios del conmutador", () => {
  it("no responde sin sesión ni a quien no es ADMIN", async () => {
    resetSession();
    expect(await getDevSwitcherState()).toBeNull();
    await loginAs(world.users.ana.email);
    expect(await getDevSwitcherState()).toBeNull();
    await loginAs(world.users.jefe.email);
    expect(await getDevSwitcherState()).toBeNull();
  });

  it("al ADMIN le da los usuarios a los que puede pasar (sin otros ADMIN ni baneados)", async () => {
    await prisma.user.create({
      data: { id: "otro-admin", email: "otro@test.local", name: "Otro Admin", role: Role.ADMIN },
    });
    await prisma.user.update({ where: { id: world.users.carl.id }, data: { banned: true } });
    await loginAs(world.users.admin.email);

    const state = await getDevSwitcherState();
    expect(state?.originalAdmin).toEqual({ id: world.users.admin.id, name: "Admin" });
    expect(state?.users.map((u) => u.name)).toEqual(["Admin", "Jefe", "Ana", "Bea"]);
  });

  it("al operario que maneja un ADMIN le da la lista y el ADMIN al que volver", async () => {
    await loginAs(world.users.admin.email);
    useSessionFrom(await switchViaHttp(world.users.ana.id));

    const state = await getDevSwitcherState();
    expect(state?.originalAdmin).toEqual({ id: world.users.admin.id, name: "Admin" });
    expect(state?.users.map((u) => u.id)).toContain(world.users.admin.id);
  });
});

describe("/login", () => {
  it("no incluye nombres, correos ni ids de usuarios aunque la variable esté encendida", async () => {
    resetSession();
    const strings = await collectStrings(await LoginPage());
    const all = strings.join("\n");

    for (const user of Object.values(world.users)) {
      expect(all).not.toContain(user.id);
      expect(all).not.toContain(user.email);
      expect(strings).not.toContain(user.name);
    }
  });
});
