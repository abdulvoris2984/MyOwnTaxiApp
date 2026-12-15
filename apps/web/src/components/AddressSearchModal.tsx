import type {
  AutocompleteItem,
  HighlightRange,
  LatLon,
  RecentPlace,
  SavedPlace,
  ServiceAreaFeature,
} from "@taxi/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../api/client";
import {
  useAutocomplete,
  useRecentPlaces,
  useRecordRecentPlace,
  useRecordSearchFeedback,
  useResolvePlace,
  useSavedPlaces,
} from "../api/hooks";
import { useDebouncedValue } from "../lib/useDebouncedValue";
import { findZone } from "../map/zone";
import { useMapStore } from "../stores/map";
import { type ActiveAddressField, type DraftPoint, useTripDraftStore } from "../stores/trip-draft";
import { HighlightedText } from "./HighlightedText";

type ListOption = {
  key: string;
  title: string;
  subtitle: string | null;
  highlight: HighlightRange[];
  badge: string | null;
  distanceM: number | null;
  inServiceArea: boolean;
  disabledReason: string | null;
  source: DraftPoint["source"];
  location: LatLon;
  providerRef: string;
  compoundId: string;
  rankInSearch: number | null;
  entrance?: string | null;
  driverComment?: string | null;
  placeId?: string | null;
};

const SAVED_TITLE: Record<SavedPlace["kind"], string> = {
  home: "Дом",
  work: "Работа",
  favorite: "Избранное",
};

function savedIcon(kind: SavedPlace["kind"]): string {
  if (kind === "home") return "🏠";
  if (kind === "work") return "💼";
  return "⭐";
}

function formatDistance(distanceM: number | null): string | null {
  if (distanceM === null) return null;
  if (distanceM < 1_000) return `${distanceM} м`;
  return `${(distanceM / 1_000).toFixed(1)} км`;
}

/**
 * Полноэкранная панель поиска адреса по паттерну WAI-ARIA Combobox:
 * - пустое поле (< 2 символов) → «Дом», «Работа», избранное и недавние адреса (0 запросов к геокодеру);
 * - ≥ 2 символов → debounce 250 мс + автоотмена устаревших запросов (AbortController в TanStack Query)
 *   + показ результатов только для актуальной строки ввода;
 * - записывает телеметрию сессии в /api/v1/geo/search-feedback (MRR).
 */
export function AddressSearchModal({ field, areas }: { field: ActiveAddressField; areas: ServiceAreaFeature[] }) {
  const currentDraft = useTripDraftStore((s) => (field === "pickup" ? s.pickup : s.dropoff));
  const pickup = useTripDraftStore((s) => s.pickup);
  const setPickup = useTripDraftStore((s) => s.setPickup);
  const setDropoff = useTripDraftStore((s) => s.setDropoff);
  const openPin = useTripDraftStore((s) => s.openPin);
  const openPlacesManager = useTripDraftStore((s) => s.openPlacesManager);
  const returnToIdle = useTripDraftStore((s) => s.returnToIdle);

  const myLocation = useMapStore((s) => s.myLocation);
  const mapCenter = useMapStore((s) => s.center);

  // Точка смещения (location bias): при выборе «Куда» смещаем к точке подачи, иначе — к GPS или центру карты
  const bias: LatLon | null =
    field === "dropoff" && pickup
      ? pickup.location
      : myLocation
        ? { lat: myLocation.lat, lon: myLocation.lon }
        : mapCenter;

  const [sessionId] = useState(() => crypto.randomUUID());
  const [query, setQuery] = useState("");
  const [editedSinceOpen, setEditedSinceOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const feedbackSentRef = useRef(false);

  const debouncedQuery = useDebouncedValue(query, 250);
  const isSearchMode = query.trim().length >= 2;
  // Защита от гонки состояний: пока debouncedQuery догоняет query, помечаем выдачу как промежуточную
  const isWaitingDebounce = query.trim() !== debouncedQuery.trim();

  const ac = useAutocomplete({
    query: debouncedQuery,
    bias,
    sessionId,
    enabled: debouncedQuery.trim().length >= 2,
  });

  const savedQuery = useSavedPlaces();
  const recentQuery = useRecentPlaces(field, 10);
  const resolvePlace = useResolvePlace();
  const recordRecent = useRecordRecentPlace();
  const recordFeedback = useRecordSearchFeedback();

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const checkInArea = useMemo(() => {
    return (loc: LatLon) => (areas.length === 0 ? true : Boolean(findZone(areas, loc.lat, loc.lon)));
  }, [areas]);

  const options = useMemo<ListOption[]>(() => {
    if (!isSearchMode) {
      const list: ListOption[] = [];

      for (const s of savedQuery.data?.items ?? []) {
        const inArea = checkInArea(s.location);
        const blocked = field === "pickup" && !inArea;
        const display =
          s.kind === "favorite"
            ? `${savedIcon(s.kind)} ${s.label || s.title}`
            : `${savedIcon(s.kind)} ${SAVED_TITLE[s.kind]}`;
        list.push({
          key: `saved-${s.id}`,
          title: display,
          subtitle: [s.title, s.entrance ? `подъезд ${s.entrance}` : null].filter(Boolean).join(" · "),
          highlight: [],
          badge: inArea ? "Сохранённое" : "Вне зоны",
          distanceM: null,
          inServiceArea: inArea,
          disabledReason: blocked ? "Подача вне зоны Ташкента недоступна" : null,
          source: "saved",
          location: s.location,
          providerRef: s.placeId ? `place:${s.placeId}` : `saved:${s.id}`,
          compoundId: `manual:saved:${s.id}`,
          rankInSearch: null,
          entrance: s.entrance,
          driverComment: s.driverComment,
          placeId: s.placeId,
        });
      }

      for (const r of recentQuery.data?.items ?? []) {
        if (list.some((x) => x.providerRef === r.placeKey)) continue;
        const inArea = checkInArea(r.location);
        const blocked = field === "pickup" && !inArea;
        list.push(mapRecentToOption(r, inArea, blocked));
      }

      return list;
    }

    // Показываем подсказки ТОЛЬКО если ответ соответствует текущему набранному тексту (защита от гонки)
    if (isWaitingDebounce || !ac.data) {
      return [];
    }

    return ac.data.items.map((item: AutocompleteItem, idx: number) => {
      const blocked = field === "pickup" && !item.inServiceArea;
      return {
        key: `${item.id}-${idx}`,
        title: item.title,
        subtitle: item.subtitle,
        highlight: item.highlight,
        badge: !item.inServiceArea
          ? "Вне зоны"
          : item.source === "saved"
            ? "Сохранённое"
            : item.source === "recent"
              ? "Недавнее"
              : null,
        distanceM: item.distanceM,
        inServiceArea: item.inServiceArea,
        disabledReason: blocked ? "Подача возможна только внутри зоны обслуживания" : null,
        source: item.source === "provider" ? "search" : item.source,
        location: item.location,
        providerRef: item.providerRef,
        compoundId: item.id,
        rankInSearch: idx + 1,
      };
    });
  }, [isSearchMode, isWaitingDebounce, ac.data, savedQuery.data, recentQuery.data, checkInArea, field]);

  const safeHighlightedIndex = options.length > 0 ? Math.min(highlightedIndex, options.length - 1) : 0;

  function sendAbandonFeedbackIfNeeded() {
    if (feedbackSentRef.current) return;
    const trimmed = debouncedQuery.trim();
    if (trimmed.length >= 2 && ac.data) {
      feedbackSentRef.current = true;
      recordFeedback.mutate({
        sessionId,
        queryNorm: trimmed.toLocaleLowerCase("ru"),
        provider: ac.data.provider,
        resultCount: ac.data.items.length,
        selectedRank: null,
        latencyMs: ac.data.tookMs,
      });
    }
  }

  function handleClose() {
    sendAbandonFeedbackIfNeeded();
    returnToIdle();
  }

  async function handleSelectOption(opt: ListOption) {
    if (opt.disabledReason) return;

    if (opt.rankInSearch !== null && ac.data && !feedbackSentRef.current) {
      feedbackSentRef.current = true;
      recordFeedback.mutate({
        sessionId,
        queryNorm: debouncedQuery.trim().toLocaleLowerCase("ru"),
        provider: ac.data.provider,
        resultCount: ac.data.items.length,
        selectedRank: opt.rankInSearch,
        latencyMs: ac.data.tookMs,
      });
    }

    let placeId: string | null = opt.placeId ?? null;
    if (!placeId && opt.source === "search") {
      try {
        const resolved = await resolvePlace.mutateAsync({
          id: opt.compoundId,
          title: opt.title,
          subtitle: opt.subtitle,
          location: opt.location,
        });
        placeId = resolved.placeId;
      } catch {
        // не блокируем выбор при сбое записи аналитики места
      }
    }

    const cleanTitle = opt.title.replace(/^(🏠|💼|⭐)\s+/, "");
    const draft: DraftPoint = {
      source: opt.source,
      title: opt.source === "saved" && opt.subtitle ? (opt.subtitle.split(" · ")[0] ?? cleanTitle) : cleanTitle,
      subtitle: opt.subtitle,
      precision: "house",
      location: opt.location,
      placeId,
      providerRef: opt.providerRef,
      inServiceArea: opt.inServiceArea,
      entrance: opt.entrance ?? null,
      driverComment: opt.driverComment ?? null,
    };

    if (field === "pickup") {
      setPickup(draft);
    } else {
      setDropoff(draft);
    }

    recordRecent.mutate({
      role: field,
      placeKey: opt.providerRef,
      title: draft.title,
      subtitle: draft.subtitle,
      location: draft.location,
    });

    returnToIdle();
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      handleClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (options.length > 0) {
        setHighlightedIndex((safeHighlightedIndex + 1) % options.length);
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (options.length > 0) {
        setHighlightedIndex((safeHighlightedIndex - 1 + options.length) % options.length);
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const target = options[safeHighlightedIndex];
      if (target && !target.disabledReason) {
        void handleSelectOption(target);
      }
    }
  }

  const listboxId = `address-listbox-${field}`;
  const activeOption = options[safeHighlightedIndex];
  const activeDescendantId = activeOption ? `address-opt-${safeHighlightedIndex}` : undefined;
  const geocoderUnavailable =
    ac.error instanceof ApiError && (ac.error.code === "GEOCODER_UNAVAILABLE" || ac.error.status === 503);

  return (
    <div className="search-modal" role="dialog" aria-modal="true" aria-label="Поиск адреса">
      <div className="search-modal__header">
        <button type="button" className="btn" onClick={handleClose} aria-label="Закрыть поиск">
          ← Назад
        </button>
        <div className="search-modal__title">{field === "pickup" ? "Откуда вас забрать?" : "Куда поедем?"}</div>
        <button type="button" className="btn" onClick={() => openPin(field)}>
          📍 На карте
        </button>
      </div>

      {/* Если пользователь уже имел выбранную точку и начал печатать новый текст — явно показываем сброс старой */}
      {currentDraft && !editedSinceOpen && (
        <div className="search-modal__current muted">
          Сейчас выбрано: <strong>{currentDraft.title}</strong> (начните вводить текст, чтобы заменить)
        </div>
      )}

      <div className="search-box">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={options.length > 0}
          aria-controls={listboxId}
          aria-activedescendant={activeDescendantId}
          aria-label={field === "pickup" ? "Поиск адреса подачи" : "Поиск адреса назначения"}
          className="input search-box__input"
          placeholder="Улица, дом или место — например, Амира Темура 15 или Чорсу"
          maxLength={200}
          value={query}
          onChange={(e) => {
            setEditedSinceOpen(true);
            setQuery(e.target.value);
            setHighlightedIndex(0);
          }}
          onKeyDown={handleKeyDown}
        />
        {query.length > 0 && (
          <button
            type="button"
            className="search-box__clear"
            aria-label="Очистить строку поиска"
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
          >
            ✕
          </button>
        )}
      </div>

      {ac.data?.degraded && isSearchMode && (
        <div className="alert alert--warn" style={{ margin: "0 var(--space-4)" }}>
          Основной геокодер недоступен — подсказки получены из резервного источника.
        </div>
      )}

      {ac.data && isSearchMode && !isWaitingDebounce && (
        <div className="search-modal__telemetry mono muted">
          провайдер: {ac.data.provider} · {ac.data.cached ? "из кэша Redis" : "живой запрос"} · {ac.data.tookMs} мс
        </div>
      )}

      <div className="search-modal__body">
        {isSearchMode && (isWaitingDebounce || ac.isLoading) && (
          <div className="skeleton-list" aria-busy="true">
            <div className="skeleton-row" />
            <div className="skeleton-row" />
            <div className="skeleton-row" />
          </div>
        )}

        {isSearchMode && geocoderUnavailable && !isWaitingDebounce && (
          <div className="empty-state card">
            <strong>Поиск адреса временно недоступен</strong>
            <p className="muted">Геокодер не отвечает — выберите точку прямо на карте пином.</p>
            <button type="button" className="btn btn--accent" onClick={() => openPin(field)}>
              📍 Указать точку на карте
            </button>
          </div>
        )}

        {isSearchMode && !isWaitingDebounce && !ac.isLoading && !ac.isError && options.length === 0 && (
          <div className="empty-state card">
            <strong>Ничего не нашли по запросу «{query.trim()}»</strong>
            <p className="muted">Проверьте написание или поставьте пин в нужное место на карте.</p>
            <button type="button" className="btn btn--accent" onClick={() => openPin(field)}>
              📍 Указать на карте
            </button>
          </div>
        )}

        {!isSearchMode && options.length === 0 && (
          <div className="empty-state card">
            <strong>Пока нет сохранённых или недавних адресов</strong>
            <p className="muted">Начните вводить название улицы, добавьте «Дом»/«Работу» или укажите точку на карте.</p>
            <div className="row" style={{ justifyContent: "center", flexWrap: "wrap" }}>
              <button type="button" className="btn" onClick={openPlacesManager}>
                ⭐ Настроить «Дом» и «Работу»
              </button>
              <button type="button" className="btn btn--accent" onClick={() => openPin(field)}>
                📍 Указать на карте
              </button>
            </div>
          </div>
        )}

        <div id={listboxId} role="listbox" tabIndex={-1} className="suggestion-list" aria-label="Подсказки адресов">
          {options.map((opt, idx) => {
            const active = idx === safeHighlightedIndex;
            const distText = formatDistance(opt.distanceM);
            return (
              <div
                key={opt.key}
                id={`address-opt-${idx}`}
                role="option"
                tabIndex={-1}
                aria-selected={active}
                aria-disabled={Boolean(opt.disabledReason)}
                className={`suggestion-item ${active ? "suggestion-item--active" : ""} ${
                  opt.disabledReason ? "suggestion-item--disabled" : ""
                }`}
                onMouseEnter={() => setHighlightedIndex(idx)}
                onMouseDown={(e) => {
                  // Не уводим фокус с поля ввода при клике мышью по подсказке
                  e.preventDefault();
                  void handleSelectOption(opt);
                }}
              >
                <div className="suggestion-item__main">
                  <div className="suggestion-item__title">
                    <HighlightedText text={opt.title} ranges={opt.highlight} />
                  </div>
                  {opt.subtitle && <div className="suggestion-item__sub">{opt.subtitle}</div>}
                  {opt.disabledReason && <div className="suggestion-item__error">{opt.disabledReason}</div>}
                </div>
                <div className="suggestion-item__side">
                  {opt.badge && (
                    <span className={`pill-badge ${opt.inServiceArea ? "" : "pill-badge--danger"}`}>{opt.badge}</span>
                  )}
                  {distText && <span className="muted mono">{distText}</span>}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function mapRecentToOption(r: RecentPlace, inArea: boolean, blocked: boolean): ListOption {
  return {
    key: `recent-${r.role}-${r.placeKey}`,
    title: `🕘 ${r.title}`,
    subtitle: r.subtitle,
    highlight: [],
    badge: inArea ? `×${r.useCount}` : "Вне зоны",
    distanceM: null,
    inServiceArea: inArea,
    disabledReason: blocked ? "Подача вне зоны Ташкента недоступна" : null,
    source: "recent",
    location: r.location,
    providerRef: r.placeKey,
    compoundId: `manual:${r.placeKey}`,
    rankInSearch: null,
  };
}
