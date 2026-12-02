"use client";

import { useTransition } from "react";
import { Undo2, Users } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { DevSwitcherUserRow } from "@/features/dev/user-switcher-queries";
import { switchDevUser } from "@/features/dev/user-switcher-actions";
import {
  DEV_SWITCHER_ROLE_LABELS,
  formatDevSwitcherUserLabel,
  groupDevSwitcherUsersByRole,
} from "@/features/dev/dev-switcher-labels";

interface DevUserSwitcherProps {
  users: DevSwitcherUserRow[];
  currentUserId?: string;
  /** ADMIN que abrió la sesión: si se está «haciendo de» otro usuario, se ofrece volver a él. */
  originalAdmin?: { id: string; name: string };
}

export function DevUserSwitcher({
  users,
  currentUserId,
  originalAdmin,
}: DevUserSwitcherProps) {
  const [pending, startTransition] = useTransition();

  const onSwitch = (userId: string) => {
    if (userId === currentUserId) return;

    startTransition(async () => {
      const result = await switchDevUser({ userId });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      // Recarga entera y pantalla bloqueada mientras: con router.push se veía la
      // pantalla del usuario anterior, con sus botones activos, hasta 15 s.
      toast.loading("Cambiando de usuario…");
      document.body.inert = true;
      window.location.assign(result.data.path);
    });
  };

  if (users.length === 0) return null;

  const canReturnToAdmin = originalAdmin && originalAdmin.id !== currentUserId;

  const groups = groupDevSwitcherUsersByRole(users);
  const currentUser = users.find((user) => user.id === currentUserId);
  const currentUserLabel = currentUser
    ? formatDevSwitcherUserLabel(currentUser)
    : null;

  return (
    <div className="space-y-2 px-2 py-1">
      <div className="flex items-center gap-2 px-1">
        <Users className="size-3.5 text-muted-foreground" />
        <span className="text-xs font-medium">Cambiar usuario</span>
      </div>
      {canReturnToAdmin ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="h-8 w-full text-xs"
          disabled={pending}
          onClick={() => onSwitch(originalAdmin.id)}
        >
          <Undo2 className="size-3.5" />
          Volver a {originalAdmin.name}
        </Button>
      ) : null}
      <Select
        value={currentUserId ?? ""}
        onValueChange={(userId) => {
          if (!userId) return;
          onSwitch(userId);
        }}
        disabled={pending}
      >
        <SelectTrigger className="h-8 w-full text-xs">
          <SelectValue placeholder="Seleccionar usuario…">
            {currentUserLabel}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {groups.map((group) => (
            <SelectGroup key={group.role}>
              <SelectLabel>{DEV_SWITCHER_ROLE_LABELS[group.role]}</SelectLabel>
              {group.users.map((user) => (
                <SelectItem key={user.id} value={user.id}>
                  {formatDevSwitcherUserLabel(user)}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
