import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { logout } from "../auth/session";
import { useAuthStore } from "../stores/auth";

/** Кто вошёл в этой вкладке + «Мои устройства» и «Выйти». */
export function AccountMenu() {
  const user = useAuthStore((s) => s.user);
  const status = useAuthStore((s) => s.status);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  if (status === "unknown") return null;
  if (!user) {
    return (
      <Link className="account-menu__login" to="/login">
        Войти
      </Link>
    );
  }

  const label = user.displayName ?? user.phoneMasked ?? "Аккаунт";
  return (
    <div className="account-menu">
      <button
        type="button"
        className="account-menu__btn"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="account-menu__avatar" aria-hidden>
          {label.slice(0, 1).toUpperCase()}
        </span>
        <span className="account-menu__name">{label}</span>
      </button>
      {open && (
        <div className="account-menu__pop" role="menu">
          <div className="account-menu__head">
            <strong>{user.displayName ?? "Без имени"}</strong>
            <span className="muted">{user.phoneMasked}</span>
            <span className="account-menu__roles">
              {user.roles.map((r) => (
                <span key={r} className="badge">
                  {r}
                </span>
              ))}
            </span>
          </div>
          <Link role="menuitem" to="/account/sessions" onClick={() => setOpen(false)}>
            Мои устройства
          </Link>
          <button
            type="button"
            role="menuitem"
            onClick={async () => {
              setOpen(false);
              await logout();
              qc.clear();
              navigate("/login");
            }}
          >
            Выйти
          </button>
        </div>
      )}
    </div>
  );
}
