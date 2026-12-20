import { canonicalizePlateInput, type DocumentKind, type DriverProfile, normalizeUzPlate } from "@taxi/contracts";
import { type FormEvent, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { isApiError } from "../../api/errors";
import {
  useAddVehicle,
  useCreateDriverProfile,
  useDocumentUrl,
  useDriverProfile,
  useMakeVehicleCurrent,
  usePatchDriverProfile,
  useSubmitProfile,
  useUploadDocument,
} from "../../api/identity";
import { RoleLayout } from "../../components/RoleLayout";
import { useSessionDraft } from "../../lib/storage";
import { hasRole, useAuthStore } from "../../stores/auth";
import {
  CLASS_OPTIONS,
  DOCUMENT_LABELS,
  missingLabel,
  ONBOARDING_STEPS,
  type OnboardingStep,
  STATUS_LABELS,
} from "./labels";

function errorText(err: unknown): string | null {
  if (!err) return null;
  if (isApiError(err, "CONCURRENT_MODIFICATION"))
    return "Профиль уже изменён в другой вкладке — данные обновлены, повторите.";
  if (isApiError(err, "PROFILE_LOCKED")) return "Заявка на проверке — сначала отзовите её на экране статуса.";
  if (isApiError(err, "VALIDATION_FAILED")) {
    const details = (err.details as Array<{ path: string; message: string }> | undefined) ?? [];
    return details.length ? details.map((d) => `${d.path}: ${d.message}`).join("; ") : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

function Stepper({ current, profile }: { current: OnboardingStep; profile: DriverProfile | undefined }) {
  const missingSteps = new Set((profile?.missing ?? []).map((m) => missingLabel(m).step));
  return (
    <ol className="stepper">
      {ONBOARDING_STEPS.map((s, i) => {
        const done = Boolean(profile) && !missingSteps.has(s.key) && s.key !== "review";
        const reachable = s.key === "profile" || Boolean(profile);
        return (
          <li
            key={s.key}
            className={`stepper__item ${s.key === current ? "stepper__item--current" : ""} ${done ? "stepper__item--done" : ""}`}
          >
            {reachable ? (
              <Link to={`/driver/onboarding/${s.key}`} aria-current={s.key === current ? "step" : undefined}>
                <span className="stepper__num">{done ? "✓" : i + 1}</span>
                {s.title}
              </Link>
            ) : (
              <span>
                <span className="stepper__num">{i + 1}</span>
                {s.title}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

// --- Шаг 1: личные данные ---

function ProfileStep({ profile, onNext }: { profile: DriverProfile | undefined; onNext: () => void }) {
  const create = useCreateDriverProfile();
  const patch = usePatchDriverProfile();
  const [draft, setDraft, clearDraft] = useSessionDraft("onboarding:profile", {
    firstName: profile?.firstName ?? "",
    lastName: profile?.lastName ?? "",
    licenseExpiresAt: profile?.licenseExpiresAt ?? "",
  });
  // Номер прав в черновик не кладём: это персональные данные, держим только в памяти формы
  const [licenseNumber, setLicenseNumber] = useState("");
  const busy = create.isPending || patch.isPending;
  const error = create.error ?? patch.error;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const body = {
      firstName: draft.firstName.trim(),
      lastName: draft.lastName.trim(),
      ...(licenseNumber.trim() ? { licenseNumber: licenseNumber.trim() } : {}),
      ...(draft.licenseExpiresAt ? { licenseExpiresAt: draft.licenseExpiresAt } : {}),
    };
    if (profile) await patch.mutateAsync({ version: profile.version, ...body });
    else await create.mutateAsync(body);
    clearDraft();
    setLicenseNumber("");
    onNext();
  }

  return (
    <form className="card list" onSubmit={(e) => onSubmit(e).catch(() => undefined)}>
      <h3 className="section-title">Личные данные и водительское удостоверение</h3>
      {!profile && (
        <div className="muted">
          Отправка формы создаст профиль водителя и выдаст роль <code>driver</code>. Роль попадёт в токен после
          обновления сессии — приложение сделает это само.
        </div>
      )}
      <div className="form-grid">
        <label className="field">
          <span>Имя</span>
          <input
            className="input"
            autoComplete="given-name"
            required
            value={draft.firstName}
            onChange={(e) => setDraft({ firstName: e.target.value })}
          />
        </label>
        <label className="field">
          <span>Фамилия</span>
          <input
            className="input"
            autoComplete="family-name"
            required
            value={draft.lastName}
            onChange={(e) => setDraft({ lastName: e.target.value })}
          />
        </label>
        <label className="field">
          <span>Номер удостоверения (серия и 7 цифр)</span>
          <input
            className="input mono"
            placeholder={profile?.licenseNumberLast4 ? `•• •••${profile.licenseNumberLast4} (сохранён)` : "AF 1234567"}
            value={licenseNumber}
            onChange={(e) => setLicenseNumber(e.target.value.toUpperCase())}
            autoComplete="off"
          />
        </label>
        <label className="field">
          <span>Действует до</span>
          <input
            className="input"
            type="date"
            value={draft.licenseExpiresAt}
            onChange={(e) => setDraft({ licenseExpiresAt: e.target.value })}
          />
        </label>
      </div>
      <div className="muted">
        На сервере хранятся только последние 4 цифры и HMAC номера — для проверки уникальности.
      </div>
      {error && (
        <div className="form-error">
          {isApiError(error, "LICENSE_TAKEN")
            ? "Это удостоверение уже зарегистрировано другим водителем."
            : errorText(error)}
        </div>
      )}
      <button
        type="submit"
        className="btn btn--accent"
        disabled={busy || !draft.firstName.trim() || !draft.lastName.trim()}
      >
        {busy ? "Сохраняю…" : profile ? "Сохранить и дальше" : "Стать водителем"}
      </button>
    </form>
  );
}

// --- Шаг 2: автомобиль ---

const EMPTY_VEHICLE = { make: "", model: "", color: "", year: "", plate: "", seats: "4", requestedClass: "econom" };

function VehicleStep({ profile, onNext }: { profile: DriverProfile; onNext: () => void }) {
  const add = useAddVehicle();
  const makeCurrent = useMakeVehicleCurrent();
  const [draft, setDraft, clearDraft] = useSessionDraft("onboarding:vehicle", EMPTY_VEHICLE);
  const plate = draft.plate ? normalizeUzPlate(draft.plate) : null;
  const canonical = canonicalizePlateInput(draft.plate);
  const hasCurrent = profile.vehicles.some((v) => v.isCurrent);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    await add.mutateAsync({
      make: draft.make.trim(),
      model: draft.model.trim(),
      color: draft.color.trim(),
      year: Number(draft.year),
      plate: draft.plate,
      seats: Number(draft.seats),
      requestedClass: draft.requestedClass,
    });
    clearDraft();
  }

  return (
    <div className="list">
      {profile.vehicles.length > 0 && (
        <div className="card list">
          <h3 className="section-title">Мои автомобили</h3>
          {profile.vehicles.map((v) => (
            <div key={v.id} className="row">
              <div>
                <span className="plate">{v.plateDisplay}</span> {v.make} {v.model}, {v.year}, {v.color} ·{" "}
                {v.vehicleClass}
                {v.isCurrent && <span className="badge badge--ok"> текущий</span>}
              </div>
              {!v.isCurrent && (
                <button
                  type="button"
                  className="btn"
                  disabled={makeCurrent.isPending}
                  onClick={() => makeCurrent.mutate(v.id)}
                >
                  Сделать текущим
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <form className="card list" onSubmit={(e) => onSubmit(e).catch(() => undefined)}>
        <h3 className="section-title">{profile.vehicles.length ? "Добавить ещё автомобиль" : "Автомобиль"}</h3>
        <div className="form-grid">
          <label className="field">
            <span>Марка</span>
            <input
              className="input"
              required
              placeholder="Chevrolet"
              value={draft.make}
              onChange={(e) => setDraft({ make: e.target.value })}
            />
          </label>
          <label className="field">
            <span>Модель</span>
            <input
              className="input"
              required
              placeholder="Cobalt"
              value={draft.model}
              onChange={(e) => setDraft({ model: e.target.value })}
            />
          </label>
          <label className="field">
            <span>Цвет</span>
            <input
              className="input"
              required
              placeholder="белый"
              value={draft.color}
              onChange={(e) => setDraft({ color: e.target.value })}
            />
          </label>
          <label className="field">
            <span>Год выпуска</span>
            <input
              className="input"
              required
              type="number"
              min={1990}
              max={2100}
              value={draft.year}
              onChange={(e) => setDraft({ year: e.target.value })}
            />
          </label>
          <label className="field">
            <span>Госномер</span>
            <input
              className="input mono"
              required
              placeholder="01 A 123 BC"
              value={draft.plate}
              onChange={(e) => setDraft({ plate: e.target.value })}
              autoComplete="off"
              aria-describedby="plate-preview"
            />
          </label>
          <label className="field">
            <span>Мест для пассажиров</span>
            <input
              className="input"
              required
              type="number"
              min={1}
              max={20}
              value={draft.seats}
              onChange={(e) => setDraft({ seats: e.target.value })}
            />
          </label>
        </div>
        <div id="plate-preview" className="plate-preview" aria-live="polite">
          {draft.plate === "" ? (
            <span className="muted">
              Форматы: «01 A 123 BC» или «01 123 ABC». Кириллицу (А, В, С…) переведём в латиницу сами.
            </span>
          ) : plate ? (
            <>
              <span className="plate">{plate.display}</span> <span className="badge badge--ok">номер распознан</span>
            </>
          ) : (
            <span className="muted">
              Пока не номер: <code>{canonical || "—"}</code> — нужен «01 A 123 BC» или «01 123 ABC» с кодом региона
            </span>
          )}
        </div>
        <fieldset className="class-picker">
          <legend>Класс</legend>
          {CLASS_OPTIONS.map((c) => (
            <label key={c.code} className={`class-option ${draft.requestedClass === c.code ? "class-option--on" : ""}`}>
              <input
                type="radio"
                name="requestedClass"
                value={c.code}
                checked={draft.requestedClass === c.code}
                onChange={() => setDraft({ requestedClass: c.code })}
              />
              <strong>{c.title}</strong>
              <span className="muted">{c.hint}</span>
            </label>
          ))}
        </fieldset>
        {add.error && <div className="form-error">{errorText(add.error)}</div>}
        <div className="row">
          <button type="submit" className="btn btn--accent" disabled={add.isPending || !plate}>
            {add.isPending ? "Сохраняю…" : "Добавить автомобиль"}
          </button>
          <button type="button" className="btn" disabled={!hasCurrent} onClick={onNext}>
            Дальше: документы →
          </button>
        </div>
      </form>
    </div>
  );
}

// --- Шаг 3: документы ---

function DocumentPreview({ id, mimeType }: { id: string; mimeType: string }) {
  const { url, isError } = useDocumentUrl(id);
  if (isError) return <span className="muted">файл недоступен</span>;
  if (!url) return <span className="doc-thumb doc-thumb--loading" role="status" aria-label="загрузка превью" />;
  if (mimeType === "application/pdf") {
    return (
      <a className="doc-thumb doc-thumb--pdf" href={url} target="_blank" rel="noreferrer">
        PDF ↗
      </a>
    );
  }
  return (
    <a href={url} target="_blank" rel="noreferrer">
      <img className="doc-thumb" src={url} alt="Загруженный документ (метаданные EXIF удалены сервером)" />
    </a>
  );
}

function DocumentSlot({ kind, profile }: { kind: DocumentKind; profile: DriverProfile }) {
  const upload = useUploadDocument();
  const latest = profile.documents.find((d) => d.kind === kind);
  const [expiresAt, setExpiresAt] = useState("");
  const withExpiry = kind !== "driver_photo";

  return (
    <div className="card doc-card">
      <div className="doc-card__head">
        <strong>{DOCUMENT_LABELS[kind]}</strong>
        {latest ? (
          <span className={`badge ${latest.status === "rejected" ? "badge--bad" : "badge--ok"}`}>{latest.status}</span>
        ) : (
          <span className="badge">нет файла</span>
        )}
      </div>
      {latest && (
        <div className="doc-card__body">
          <DocumentPreview id={latest.id} mimeType={latest.mimeType} />
          <div className="muted">
            {latest.mimeType} · {(latest.sizeBytes / 1024).toFixed(1)} КБ
            {latest.expiresAt ? ` · до ${latest.expiresAt}` : ""}
          </div>
        </div>
      )}
      {withExpiry && (
        <label className="field">
          <span>Срок действия (если указан)</span>
          <input className="input" type="date" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
        </label>
      )}
      <label className="btn upload-btn">
        {latest ? "Заменить файл" : "Выбрать файл"}
        <input
          type="file"
          accept={withExpiry ? "image/jpeg,image/png,application/pdf" : "image/jpeg,image/png"}
          className="visually-hidden"
          disabled={upload.isPending}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) upload.mutate({ kind, file, expiresAt: expiresAt || undefined });
          }}
        />
      </label>
      {upload.progress !== null && (
        <progress className="progress" max={1} value={upload.progress} aria-label="Загрузка файла">
          {Math.round(upload.progress * 100)}%
        </progress>
      )}
      {upload.error && (
        <div className="form-error">
          {isApiError(upload.error, "UNSUPPORTED_MEDIA_TYPE")
            ? withExpiry
              ? "Это не JPEG, PNG или PDF (тип проверяется по содержимому файла, а не по расширению)."
              : "Для фото подходит только JPEG или PNG (тип проверяется по содержимому файла)."
            : isApiError(upload.error, "PAYLOAD_TOO_LARGE")
              ? "Файл больше 5 МБ — уменьшите фото."
              : errorText(upload.error)}
        </div>
      )}
    </div>
  );
}

function DocumentsStep({ profile, onNext }: { profile: DriverProfile; onNext: () => void }) {
  const kinds: DocumentKind[] = ["license_front", "license_back", "vehicle_registration", "driver_photo"];
  return (
    <div className="list">
      <div className="muted">
        JPEG, PNG или PDF до 5 МБ. Из фотографий сервер вырезает EXIF — там бывают GPS-координаты места съёмки.
      </div>
      <div className="doc-grid">
        {kinds.map((k) => (
          <DocumentSlot key={k} kind={k} profile={profile} />
        ))}
      </div>
      <button type="button" className="btn btn--accent" onClick={onNext}>
        Дальше: проверка и отправка →
      </button>
    </div>
  );
}

// --- Шаг 4: проверка и отправка ---

function ReviewStep({ profile }: { profile: DriverProfile }) {
  const submit = useSubmitProfile();
  const navigate = useNavigate();
  const current = profile.vehicles.find((v) => v.isCurrent);
  return (
    <div className="card list">
      <h3 className="section-title">Проверьте заявку</h3>
      <div>
        <strong>
          {profile.firstName} {profile.lastName}
        </strong>
        <div className="muted">
          права: {profile.licenseNumberLast4 ? `•••${profile.licenseNumberLast4}` : "не указаны"} · до{" "}
          {profile.licenseExpiresAt ?? "—"}
        </div>
      </div>
      <div>
        {current ? (
          <>
            <span className="plate">{current.plateDisplay}</span> {current.make} {current.model} ·{" "}
            {current.vehicleClass}
          </>
        ) : (
          <span className="muted">нет текущего автомобиля</span>
        )}
      </div>
      <div className="muted">документов загружено: {profile.documents.length}</div>
      {profile.missing.length > 0 ? (
        <div className="banner banner--warn">
          Не хватает:
          <ul>
            {profile.missing.map((m) => {
              const l = missingLabel(m);
              return (
                <li key={m}>
                  <Link to={`/driver/onboarding/${l.step}`}>{l.text}</Link>
                </li>
              );
            })}
          </ul>
        </div>
      ) : (
        <div className="banner">
          Всё заполнено. После отправки менять заявку нельзя, пока её не проверит администратор.
        </div>
      )}
      {submit.error && <div className="form-error">{errorText(submit.error)}</div>}
      <button
        type="button"
        className="btn btn--accent"
        disabled={profile.missing.length > 0 || submit.isPending}
        onClick={() =>
          submit
            .mutateAsync(profile.version)
            .then(() => navigate("/driver/status"))
            .catch(() => undefined)
        }
      >
        {submit.isPending ? "Отправляю…" : "Отправить на проверку"}
      </button>
    </div>
  );
}

/** Мастер онбординга водителя. Шаг — в URL, чтобы перезагрузка не сбрасывала мастер; черновики — в sessionStorage. */
export function DriverOnboarding() {
  const { step = "profile" } = useParams();
  const navigate = useNavigate();
  const isDriver = useAuthStore((s) => hasRole(s.user, "driver"));
  const profile = useDriverProfile();
  const current = (ONBOARDING_STEPS.find((s) => s.key === step)?.key ?? "profile") as OnboardingStep;
  const data = profile.data;

  if (isDriver && profile.isLoading) return <div className="auth-splash">Загружаю профиль…</div>;
  if (current !== "profile" && !data) return <Navigate to="/driver/onboarding/profile" replace />;
  if (data && (data.status === "pending_review" || data.status === "suspended" || data.status === "approved")) {
    return <Navigate to={data.status === "approved" ? "/driver" : "/driver/status"} replace />;
  }
  const go = (s: OnboardingStep) => navigate(`/driver/onboarding/${s}`);

  return (
    <RoleLayout screen="driver">
      <div className="row" style={{ flexWrap: "wrap" }}>
        <div>
          <h2 style={{ margin: 0 }}>Регистрация водителя</h2>
          <div className="muted">статус профиля: {data ? STATUS_LABELS[data.status] : "ещё не создан"}</div>
        </div>
      </div>
      {data?.status === "rejected" && (
        <div className="banner banner--bad">
          Заявка отклонена: <strong>{data.rejectReason ?? "без причины"}</strong>. Исправьте данные — профиль вернётся в
          черновик.
        </div>
      )}
      <Stepper current={current} profile={data} />
      {current === "profile" && <ProfileStep key={data?.version ?? 0} profile={data} onNext={() => go("vehicle")} />}
      {current === "vehicle" && data && <VehicleStep profile={data} onNext={() => go("documents")} />}
      {current === "documents" && data && <DocumentsStep profile={data} onNext={() => go("review")} />}
      {current === "review" && data && <ReviewStep profile={data} />}
    </RoleLayout>
  );
}
