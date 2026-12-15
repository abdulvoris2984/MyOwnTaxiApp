import type { LayerSpecification, StyleSpecification } from "maplibre-gl";

/** Выражение Style Spec: русское имя, а если его нет — местное. */
const RU_NAME = ["coalesce", ["get", "name:ru"], ["get", "name"]];

/**
 * В стилях OpenFreeMap подписи двуязычные («латиница + оригинал»). Переписываем text-field
 * у всех подписей-названий на русский. Номера домов и номера дорог (поля housenumber, ref) не трогаем.
 * Срабатывает через transformStyle — после загрузки style.json, до отрисовки.
 */
export function rewriteLabels(lang: string | null) {
  if (lang !== "ru") return undefined;
  return (_previous: StyleSpecification | undefined, next: StyleSpecification): StyleSpecification => ({
    ...next,
    layers: next.layers.map((layer): LayerSpecification => {
      if (layer.type !== "symbol") return layer;
      const field = layer.layout?.["text-field"];
      if (!field || !JSON.stringify(field).includes('"name')) return layer;
      return { ...layer, layout: { ...layer.layout, "text-field": RU_NAME as never } };
    }),
  });
}
