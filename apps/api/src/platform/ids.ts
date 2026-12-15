import { v7 as uuidv7 } from "uuid";

/**
 * UUIDv7: первые 48 бит — время в миллисекундах. Новые ключи ложатся в «конец» B-tree индекса
 * (меньше разделений страниц), а сортировка по id ≈ сортировка по времени создания.
 */
export function newId(): string {
  return uuidv7();
}
