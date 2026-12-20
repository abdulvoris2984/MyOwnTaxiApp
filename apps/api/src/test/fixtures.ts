import { crc32, deflateSync } from "node:zlib";

/**
 * Маленькие, но настоящие файлы для тестов загрузки документов.
 * Метаданные (EXIF с «GPS», текстовые чанки PNG) вшиваем сами, чтобы проверить, что сервер их вырезает.
 */

/** Минимальный корректный JPEG 1×1 (baseline) — без метаданных. */
const TINY_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

export const GPS_MARKER = "GPS 41.3111N 69.2797E";

function segment(marker: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = marker;
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

/** JPEG с сегментами APP1 (EXIF с «координатами») и COM (комментарий) сразу после SOI. */
export function jpegWithExif(): Buffer {
  const base = Buffer.from(TINY_JPEG_BASE64, "base64");
  const exif = segment(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), Buffer.from(GPS_MARKER, "latin1")]));
  const comment = segment(0xfe, Buffer.from("snapped at home", "latin1"));
  return Buffer.concat([base.subarray(0, 2), exif, comment, base.subarray(2)]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Корректный PNG 1×1 (жёлтый пиксель) с текстовым чанком tEXt и чанком eXIf. */
export function pngWithText(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // ширина
  ihdr.writeUInt32BE(1, 4); // высота
  ihdr[8] = 8; // глубина цвета
  ihdr[9] = 2; // RGB
  const raw = Buffer.from([0, 0xff, 0xcc, 0x00]); // фильтр 0 + один пиксель RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("tEXt", Buffer.from(`Comment\0${GPS_MARKER}`, "latin1")),
    pngChunk("eXIf", Buffer.from(`MM\0*${GPS_MARKER}`, "latin1")),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function tinyPdf(): Buffer {
  return Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "latin1");
}

/** Multipart-тело для app.inject: поля + один файл. */
export function multipartBody(
  fields: Record<string, string>,
  file: { name: string; contentType: string; content: Buffer } | null,
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----taxi${Math.random().toString(16).slice(2)}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      ),
      file.content,
      Buffer.from("\r\n"),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}
