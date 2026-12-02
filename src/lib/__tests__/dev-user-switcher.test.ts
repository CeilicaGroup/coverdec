import { afterEach, describe, expect, it, vi } from "vitest";

// Sin base de datos en los unitarios: la auditoría de la acción no debe tocar Prisma.
vi.mock("@/lib/audit/record-audit-event", () => ({ recordAuditEvent: vi.fn() }));

describe("isDevUserSwitcherEnabled", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function loadHelper() {
    return import("@/lib/dev-user-switcher");
  }

  it("is enabled in production when flag is true", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ENABLE_DEV_USER_SWITCHER", "true");
    const { isDevUserSwitcherEnabled } = await loadHelper();
    expect(isDevUserSwitcherEnabled()).toBe(true);
  });

  it("is disabled in production when flag is absent", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ENABLE_DEV_USER_SWITCHER", "");
    const { isDevUserSwitcherEnabled } = await loadHelper();
    expect(isDevUserSwitcherEnabled()).toBe(false);
  });

  it("is enabled in development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ENABLE_DEV_USER_SWITCHER", "");
    const { isDevUserSwitcherEnabled } = await loadHelper();
    expect(isDevUserSwitcherEnabled()).toBe(true);
  });

  it("is enabled outside development when flag is true", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("ENABLE_DEV_USER_SWITCHER", "true");
    const { isDevUserSwitcherEnabled } = await loadHelper();
    expect(isDevUserSwitcherEnabled()).toBe(true);
  });

  it("is disabled outside development when flag is absent", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("ENABLE_DEV_USER_SWITCHER", "");
    const { isDevUserSwitcherEnabled } = await loadHelper();
    expect(isDevUserSwitcherEnabled()).toBe(false);
  });
});

// Importa en frío better-auth + Prisma: con la suite en paralelo supera los 5s por defecto.
describe("switchDevUser guard", { timeout: 60_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("rejects when switcher is disabled", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { switchDevUser } = await import("@/features/dev/user-switcher-actions");
    expect(await switchDevUser({ userId: "user-1" })).toEqual({
      ok: false,
      error: "El conmutador de usuario no está disponible.",
    });
  });
});

describe("getDevSwitcherState guard", { timeout: 60_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("returns nothing when switcher is disabled", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ENABLE_DEV_USER_SWITCHER", "");
    const { getDevSwitcherState } = await import("@/features/dev/user-switcher-queries");
    expect(await getDevSwitcherState()).toBeNull();
  });
});

describe("user switch authority (reglas puras)", () => {
  const NOW = new Date("2026-12-02T10:00:00Z");

  async function load() {
    return import("@/lib/user-switch-authority");
  }

  it("un baneo sin fecha de fin o con fin futuro cuenta como baneado; uno vencido, no", async () => {
    const { isBannedUser } = await load();
    expect(isBannedUser({ banned: true, banExpires: null }, NOW)).toBe(true);
    expect(isBannedUser({ banned: true, banExpires: new Date("2026-12-03T00:00:00Z") }, NOW)).toBe(true);
    expect(isBannedUser({ banned: true, banExpires: new Date("2026-12-01T00:00:00Z") }, NOW)).toBe(false);
    expect(isBannedUser({ banned: false, banExpires: null }, NOW)).toBe(false);
    expect(isBannedUser({ banned: null, banExpires: null }, NOW)).toBe(false);
  });

  it("el ADMIN puede pasar a cualquier no-ADMIN activo y volver a sí mismo; nunca a otro ADMIN", async () => {
    const { Role } = await import("@/generated/prisma");
    const { canSwitchTo } = await load();
    const user = (id: string, role: (typeof Role)[keyof typeof Role], banned = false) => ({
      id,
      role,
      banned,
      banExpires: null,
    });
    expect(canSwitchTo("adm", user("op", Role.OPERARIO), NOW)).toBe(true);
    expect(canSwitchTo("adm", user("jefe", Role.JEFE_PRODUCCION), NOW)).toBe(true);
    expect(canSwitchTo("adm", user("adm", Role.ADMIN), NOW)).toBe(true);
    expect(canSwitchTo("adm", user("otro", Role.ADMIN), NOW)).toBe(false);
    expect(canSwitchTo("adm", user("op", Role.OPERARIO, true), NOW)).toBe(false);
  });
});

describe("groupDevSwitcherUsersByRole", () => {
  it("groups users by role in display order", async () => {
    const { Role } = await import("@/generated/prisma");
    const { groupDevSwitcherUsersByRole } = await import(
      "@/features/dev/dev-switcher-labels"
    );
    const groups = groupDevSwitcherUsersByRole([
      { id: "1", role: Role.OPERARIO, name: "Op" },
      { id: "2", role: Role.ADMIN, name: "Admin" },
      { id: "3", role: Role.JEFE_PRODUCCION, name: "Jefe" },
    ]);
    expect(groups.map((g) => g.role)).toEqual([
      Role.ADMIN,
      Role.JEFE_PRODUCCION,
      Role.OPERARIO,
    ]);
    expect(groups[0]?.users).toHaveLength(1);
    expect(groups[0]?.users[0]?.name).toBe("Admin");
  });
});
