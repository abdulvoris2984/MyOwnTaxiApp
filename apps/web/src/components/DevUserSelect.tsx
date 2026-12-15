import type { UserRole } from "@taxi/contracts";
import { useDevUsers } from "../api/hooks";
import { useAppStore } from "../stores/app";

/**
 * Переключатель тестового пользователя вкладки (X-Dev-User-Id в sessionStorage).
 * Две соседние вкладки браузера могут быть под разными пассажирами одновременно.
 */
export function DevUserSelect({ filterRole }: { filterRole?: UserRole }) {
  const users = useDevUsers();
  const devUserId = useAppStore((s) => s.devUserId);
  const setDevUserId = useAppStore((s) => s.setDevUserId);

  const list = (users.data?.items ?? []).filter((u) => !filterRole || u.role === filterRole);
  if (list.length === 0) return null;

  return (
    <label className="dev-user-select" title="Временная dev-аутентификация (X-Dev-User-Id, отдельно на вкладку)">
      <span className="dev-user-select__tag">Dev-аккаунт:</span>
      <select
        className="dev-user-select__input"
        value={devUserId}
        onChange={(e) => setDevUserId(e.target.value)}
        aria-label="Текущий dev-пользователь вкладки"
      >
        {list.map((u) => (
          <option key={u.id} value={u.id}>
            {u.displayName} ({u.role})
          </option>
        ))}
      </select>
    </label>
  );
}
