/**
 * Проверка и очистка загружаемых документов (ADR 0024).
 * - Тип файла определяем по СИГНАТУРЕ (magic bytes) в начале содержимого, а не по расширению
 *   или Content-Type от клиента: «.jpg», внутри которого исполняемый файл, отклоняется.
 * - Из фотографий вырезаем метаданные (EXIF/XMP/IPTC в JPEG, eXIf/текстовые чанки в PNG):
 *   в EXIF бывают GPS-координаты места съёмки — это утечка домашнего адреса водителя.
 */

export type AllowedMime = "image/jpeg" | "image/png" | "application/pdf";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function detectMimeType(buf: Buffer): AllowedMime | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (buf.length >= 5 && buf.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  return null;
}

/**
 * JPEG = последовательность сегментов «FF xx [длина 2 байта] данные». Копируем всё, кроме
 * APP1 (EXIF и XMP), APP13 (IPTC/Photoshop) и COM (комментарии). После маркера SOS (FF DA)
 * идут сжатые данные изображения — их копируем как есть до конца файла.
 */
export function stripJpegMetadata(buf: Buffer): Buffer {
  const out: Buffer[] = [buf.subarray(0, 2)]; // SOI
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) throw new Error("повреждённый JPEG: ожидался маркер сегмента");
    const marker = buf[i + 1] as number;
    if (marker === 0xff) {
      i += 1; // байт-заполнитель
      continue;
    }
    if (marker === 0xda) {
      out.push(buf.subarray(i)); // SOS и сжатые данные до конца
      return Buffer.concat(out);
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      out.push(buf.subarray(i, i + 2)); // маркеры без длины
      i += 2;
      continue;
    }
    const length = buf.readUInt16BE(i + 2);
    const end = i + 2 + length;
    if (length < 2 || end > buf.length) throw new Error("повреждённый JPEG: неверная длина сегмента");
    const drop = marker === 0xe1 || marker === 0xed || marker === 0xfe;
    if (!drop) out.push(buf.subarray(i, end));
    i = end;
  }
  return Buffer.concat(out);
}

/** PNG = сигнатура + чанки «длина, тип, данные, CRC». Убираем eXIf, tEXt, zTXt, iTXt и tIME. */
export function stripPngMetadata(buf: Buffer): Buffer {
  const DROP = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"]);
  const out: Buffer[] = [buf.subarray(0, 8)];
  let i = 8;
  while (i + 12 <= buf.length) {
    const length = buf.readUInt32BE(i);
    const type = buf.subarray(i + 4, i + 8).toString("latin1");
    const end = i + 12 + length;
    if (end > buf.length) throw new Error("повреждённый PNG: чанк выходит за конец файла");
    if (!DROP.has(type)) out.push(buf.subarray(i, end));
    i = end;
    if (type === "IEND") break;
  }
  return Buffer.concat(out);
}

/** Есть ли в JPEG сегмент EXIF (для тестов и проверки результата). */
export function jpegHasExif(buf: Buffer): boolean {
  let i = 2;
  while (i + 4 <= buf.length && buf[i] === 0xff) {
    const marker = buf[i + 1] as number;
    if (marker === 0xda) return false;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const length = buf.readUInt16BE(i + 2);
    if (marker === 0xe1 && buf.subarray(i + 4, i + 8).toString("latin1") === "Exif") return true;
    i += 2 + length;
  }
  return false;
}

export function sanitizeDocument(buf: Buffer, mime: AllowedMime): Buffer {
  if (mime === "image/jpeg") return stripJpegMetadata(buf);
  if (mime === "image/png") return stripPngMetadata(buf);
  return buf; // PDF храним как есть (метаданные PDF — задача Фазы 14)
}
