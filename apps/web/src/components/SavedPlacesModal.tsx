import type { AutocompleteItem, LatLon, SavedPlace, SavedPlaceKind } from "@taxi/contracts";
import { useState } from "react";
import {
  useAutocomplete,
  useCreateSavedPlace,
  useDeleteSavedPlace,
  useSavedPlaces,
  useUpdateSavedPlace,
} from "../api/hooks";
import { useDebouncedValue } from "../lib/useDebouncedValue";
import { useMapStore } from "../stores/map";
import { useTripDraftStore } from "../stores/trip-draft";
import { HighlightedText } from "./HighlightedText";

const KIND_LABELS: Record<SavedPlaceKind, string> = {
  home: "🏠 Дом",
  work: "💼 Работа",
  favorite: "⭐ Избранное",
};

/**
 * Экран «Мои места»: управление «Домом», «Работой» и избранными адресами,
 * включая редактирование подъезда и комментария для водителя.
 */
export function SavedPlacesModal() {
  const saved = useSavedPlaces();
  const createPlace = useCreateSavedPlace();
  const updatePlace = useUpdateSavedPlace();
  const deletePlace = useDeleteSavedPlace();
  const returnToIdle = useTripDraftStore((s) => s.returnToIdle);
  const pickup = useTripDraftStore((s) => s.pickup);
  const mapCenter = useMapStore((s) => s.center);

  const [kind, setKind] = useState<SavedPlaceKind>("home");
  const [label, setLabel] = useState("");
  const [searchText, setSearchText] = useState("");
  const [selectedTitle, setSelectedTitle] = useState("");
  const [selectedSubtitle, setSelectedSubtitle] = useState<string | null>(null);
  const [selectedLocation, setSelectedLocation] = useState<LatLon | null>(null);
  const [entrance, setEntrance] = useState("");
  const [driverComment, setDriverComment] = useState("");

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editEntrance, setEditEntrance] = useState("");
  const [editComment, setEditComment] = useState("");

  const [sessionId] = useState(() => crypto.randomUUID());
  const debounced = useDebouncedValue(searchText, 250);
  const ac = useAutocomplete({
    query: debounced,
    bias: mapCenter ?? { lat: 41.3111, lon: 69.2797 },
    sessionId,
    enabled: debounced.trim().length >= 2 && selectedLocation === null,
  });

  function pickCandidate(item: AutocompleteItem) {
    setSelectedTitle(item.title);
    setSelectedSubtitle(item.subtitle);
    setSelectedLocation(item.location);
    setSearchText(item.title);
  }

  function pickCurrentMapPoint() {
    const source =
      pickup ??
      (mapCenter
        ? {
            title: `Точка на карте (${mapCenter.lat.toFixed(5)}, ${mapCenter.lon.toFixed(5)})`,
            subtitle: "Ташкент",
            location: mapCenter,
          }
        : null);
    if (!source) return;
    setSelectedTitle(source.title);
    setSelectedSubtitle(source.subtitle);
    setSelectedLocation(source.location);
    setSearchText(source.title);
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedLocation || !selectedTitle.trim()) return;
    await createPlace.mutateAsync({
      kind,
      label: kind === "favorite" ? label.trim() || null : null,
      title: selectedTitle.trim(),
      subtitle: selectedSubtitle,
      location: selectedLocation,
      entrance: entrance.trim() || null,
      driverComment: driverComment.trim() || null,
    });
    setLabel("");
    setSearchText("");
    setSelectedTitle("");
    setSelectedSubtitle(null);
    setSelectedLocation(null);
    setEntrance("");
    setDriverComment("");
  }

  function startEdit(p: SavedPlace) {
    setEditingId(p.id);
    setEditLabel(p.label ?? "");
    setEditEntrance(p.entrance ?? "");
    setEditComment(p.driverComment ?? "");
  }

  async function saveEdit(p: SavedPlace) {
    await updatePlace.mutateAsync({
      id: p.id,
      label: p.kind === "favorite" ? editLabel.trim() || null : null,
      entrance: editEntrance.trim() || null,
      driverComment: editComment.trim() || null,
    });
    setEditingId(null);
  }

  const items = saved.data?.items ?? [];
  const hasHome = items.some((i) => i.kind === "home");
  const hasWork = items.some((i) => i.kind === "work");

  return (
    <div className="search-modal" role="dialog" aria-modal="true" aria-label="Мои сохранённые места">
      <div className="search-modal__header">
        <button type="button" className="btn" onClick={returnToIdle}>
          ← Назад к карте
        </button>
        <div className="search-modal__title">Мои места</div>
        <span />
      </div>

      <div className="search-modal__body" style={{ padding: "var(--space-3) var(--space-4)" }}>
        <form className="card list" onSubmit={handleCreate}>
          <strong>Добавить место</strong>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {(["home", "work", "favorite"] as const).map((k) => (
              <button
                key={k}
                type="button"
                className={`btn ${kind === k ? "btn--accent" : ""}`}
                onClick={() => setKind(k)}
              >
                {KIND_LABELS[k]}
                {k === "home" && hasHome ? " (занято)" : ""}
                {k === "work" && hasWork ? " (занято)" : ""}
              </button>
            ))}
          </div>

          {kind === "favorite" && (
            <input
              className="input"
              placeholder="Название метки (например, Спортзал или Родители)"
              maxLength={80}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          )}

          <div className="row" style={{ alignItems: "stretch" }}>
            <input
              className="input"
              placeholder="Найдите адрес (например, Амира Темура 15)"
              value={searchText}
              onChange={(e) => {
                setSearchText(e.target.value);
                // Редактирование текста сбрасывает ранее выбранную координату
                setSelectedLocation(null);
              }}
            />
            <button type="button" className="btn" onClick={pickCurrentMapPoint} title="Взять текущую точку карты">
              📍 С карты
            </button>
          </div>

          {selectedLocation === null && (ac.data?.items.length ?? 0) > 0 && (
            <ul className="suggestion-list suggestion-list--compact">
              {ac.data?.items.slice(0, 5).map((item) => (
                <li key={item.id}>
                  <button type="button" className="suggestion-btn" onClick={() => pickCandidate(item)}>
                    <span>
                      <HighlightedText text={item.title} ranges={item.highlight} />
                    </span>
                    {item.subtitle && <span className="muted">{item.subtitle}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}

          {selectedLocation && (
            <div className="muted mono">
              Выбрано: {selectedTitle} ({selectedLocation.lat.toFixed(5)}, {selectedLocation.lon.toFixed(5)})
            </div>
          )}

          <div className="row">
            <input
              className="input"
              style={{ maxWidth: 150 }}
              placeholder="Подъезд (напр. 3)"
              maxLength={40}
              value={entrance}
              onChange={(e) => setEntrance(e.target.value)}
            />
            <input
              className="input"
              placeholder="Комментарий водителю (шлагбаум, ориентир)"
              maxLength={300}
              value={driverComment}
              onChange={(e) => setDriverComment(e.target.value)}
            />
          </div>

          <button
            type="submit"
            className="btn btn--accent"
            style={{ justifyContent: "center" }}
            disabled={!selectedLocation || createPlace.isPending}
          >
            {createPlace.isPending ? "Сохраняю…" : "Сохранить место"}
          </button>
        </form>

        <h3 className="section-title">Сохранённые ({items.length})</h3>
        {items.length === 0 && <div className="muted">Пока ничего не сохранено.</div>}
        <div className="list">
          {items.map((p) => {
            const isEditing = editingId === p.id;
            return (
              <div key={p.id} className="card list">
                <div className="row">
                  <div>
                    <strong>
                      {KIND_LABELS[p.kind]}
                      {p.kind === "favorite" && p.label ? ` · ${p.label}` : ""}
                    </strong>
                    <div>{p.title}</div>
                    {p.subtitle && <div className="muted">{p.subtitle}</div>}
                    {(p.entrance || p.driverComment) && !isEditing && (
                      <div className="muted">
                        {[p.entrance ? `Подъезд: ${p.entrance}` : null, p.driverComment].filter(Boolean).join(" · ")}
                      </div>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => (isEditing ? setEditingId(null) : startEdit(p))}
                    >
                      {isEditing ? "Отмена" : "Изменить"}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={deletePlace.isPending}
                      onClick={() => deletePlace.mutate(p.id)}
                    >
                      Удалить
                    </button>
                  </div>
                </div>

                {isEditing && (
                  <div className="list" style={{ marginTop: "var(--space-2)" }}>
                    {p.kind === "favorite" && (
                      <input
                        className="input"
                        placeholder="Метка избранного"
                        maxLength={80}
                        value={editLabel}
                        onChange={(e) => setEditLabel(e.target.value)}
                      />
                    )}
                    <div className="row">
                      <input
                        className="input"
                        style={{ maxWidth: 150 }}
                        placeholder="Подъезд"
                        maxLength={40}
                        value={editEntrance}
                        onChange={(e) => setEditEntrance(e.target.value)}
                      />
                      <input
                        className="input"
                        placeholder="Комментарий водителю"
                        maxLength={300}
                        value={editComment}
                        onChange={(e) => setEditComment(e.target.value)}
                      />
                    </div>
                    <button
                      type="button"
                      className="btn btn--accent"
                      disabled={updatePlace.isPending}
                      onClick={() => saveEdit(p)}
                    >
                      Сохранить изменения
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
