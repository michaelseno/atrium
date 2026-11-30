import { roleInfo } from "../roles";

/**
 * Circle with role initials. `labelled` = no adjacent role name, so it is exposed as an image with the role name;
 * otherwise it is decorative (aria-hidden).
 */
export function RoleAvatar({ role, size = "md", ring, labelled = false }: {
  role: string; size?: "md" | "sm"; ring?: "working" | "queued" | "waiting"; labelled?: boolean;
}) {
  const info = roleInfo(role);
  const owner = role === "owner";
  const cls = ["avatar", size === "sm" ? "avatar-sm" : "", owner ? "avatar-owner" : "", ring ? `ring-${ring}` : ""].filter(Boolean).join(" ");
  const text = owner ? "You" : info.initials;
  return labelled
    ? <span className={cls} role="img" aria-label={info.name} data-role={role}>{text}</span>
    : <span className={cls} aria-hidden="true" data-role={role}>{text}</span>;
}
