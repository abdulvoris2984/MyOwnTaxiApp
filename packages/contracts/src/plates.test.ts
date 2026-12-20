import { describe, expect, it } from "vitest";
import { canonicalizePlateInput, normalizeUzPlate } from "./plates";

describe("Госномера Узбекистана (ADR 0024)", () => {
  it.each([
    ["01 A 123 BC", "01A123BC", "01 A 123 BC"],
    ["01a123bc", "01A123BC", "01 A 123 BC"],
    ["01-A-123-BC", "01A123BC", "01 A 123 BC"],
    // Кириллица с русской раскладки — тот же номер
    ["01 А 123 ВС", "01A123BC", "01 A 123 BC"],
    ["01 123 ABC", "01123ABC", "01 123 ABC"],
    ["10 777 МАХ", "10777MAX", "10 777 MAX"],
    ["95 X 505 XX", "95X505XX", "95 X 505 XX"],
  ])("«%s» → %s", (input, normalized, display) => {
    expect(normalizeUzPlate(input)).toEqual({ normalized, display });
  });

  it.each([
    ["02 A 123 BC", "несуществующий код региона"],
    ["01 A 12 BC", "мало цифр"],
    ["A 123 BC 77", "российский формат"],
    ["01 Ж 123 BC", "кириллица без латинского двойника"],
    ["", "пусто"],
  ])("«%s» отклоняется (%s)", (input) => {
    expect(normalizeUzPlate(input)).toBeNull();
  });

  it("предпросмотр приводит ввод к канону даже без полного номера", () => {
    expect(canonicalizePlateInput("01 а 1")).toBe("01A1");
  });
});
