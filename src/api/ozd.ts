import { inflateRawSync } from 'node:zlib';

const MODULE_CLASS = 'OZBINDEDDATAMODULE';
const SET_TYPE = 'ByteArraySet';

const TYPE_NUMBER = 0x01;
const TYPE_INT = 0x02;
const TYPE_STRING = 0x0c;
const TYPE_BINARY = 0xd4;

const FLAG_NULL = 0x01;
const FLAG_PRESENT = 0x00;

const ZIP_LOCAL_FILE_HEADER = 0x04034b50;
const ZIP_CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;

function zipSignature(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
}

const ZIP_ENTRY = 'b0';

const CERTIFICATE_FIELDS = new Map<string, ReadonlySet<string>>([
  ['SQL_91', new Set(['STUNO', 'KOR_NM', 'ENG_NM', 'SCHREG_FG_NM', 'SYS_DATE_KOR'])],
  [
    'SQL_92',
    new Set([
      'PROG_CORS_FG',
      'TITLE_KOR_NM',
      'UNIVS_DEPT_KOR_NM',
      'UNIVS_DEPT_KOR_NM2',
      'DEPT_KOR_NM',
    ]),
  ],
]);

export type DataModuleRow = Record<string, string | null>;

interface Field {
  type: number;
  name: string;
}

interface Dataset {
  name: string;
  fields: Array<Field>;
}

interface RowLocation {
  size: number;
  offset: number;
}

class Reader {
  private pos = 0;

  public constructor(private readonly buf: Buffer) {}

  public byte(): number {
    this.ensure(1);
    return this.buf[this.pos++]!;
  }

  public uint16(): number {
    this.ensure(2);
    const value = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return value;
  }

  public uint32(): number {
    this.ensure(4);
    const value = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return value;
  }

  public skip(length: number): void {
    this.ensure(length);
    this.pos += length;
  }

  public string(): string {
    return this.read(this.uint16()).toString('utf8');
  }

  public read(length: number): Buffer {
    this.ensure(length);
    const value = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return value;
  }

  public get offset(): number {
    return this.pos;
  }

  private ensure(length: number): void {
    if (this.pos + length > this.buf.length) {
      throw new Error('OZD data module is truncated');
    }
  }
}

function readSchema(buf: Buffer): { datasets: Array<Dataset>; offset: number } {
  const reader = new Reader(buf);
  reader.uint32();
  reader.string();
  reader.uint32();
  if (reader.string() !== MODULE_CLASS) {
    throw new Error('OZD data module has an unexpected class');
  }
  reader.skip(12);
  const datasetCount = reader.uint16();

  const datasets: Array<Dataset> = [];
  for (let i = 0; i < datasetCount; i++) {
    const name = reader.string();
    if (reader.string() !== SET_TYPE) {
      throw new Error(`OZD dataset ${i} has an unexpected set type`);
    }
    reader.string();
    const fieldCount = reader.uint32();
    reader.uint32();
    reader.skip(3);
    const fields: Array<Field> = [];
    for (let j = 0; j < fieldCount; j++) {
      const type = reader.byte();
      const fieldName = reader.string();
      reader.skip(8);
      fields.push({ type, name: fieldName });
    }
    reader.skip(11);
    datasets.push({ name, fields });
  }

  return { datasets, offset: reader.offset };
}

function readDirectory(buf: Buffer, offset: number): RowLocation[] {
  const recordAreaSize = buf.readUInt32BE(offset);
  const recordAreaStart = buf.length - recordAreaSize;
  if (recordAreaStart < offset + 4) {
    throw new Error('OZD record area is out of range');
  }
  const pairCount = (recordAreaStart - offset - 4) / 8;
  if (!Number.isInteger(pairCount)) {
    throw new Error('OZD directory has an unexpected length');
  }

  const rows: Array<RowLocation> = [];
  for (let i = 0; i < pairCount; i++) {
    rows.push({
      size: buf.readUInt32BE(offset + 4 + i * 8),
      offset: buf.readUInt32BE(offset + 8 + i * 8),
    });
  }
  return rows;
}

function readRow(
  buf: Buffer,
  offset: number,
  fields: Array<Field>,
  selectedFields: ReadonlySet<string> | undefined,
): { row: DataModuleRow; end: number } {
  const row: DataModuleRow = {};
  let pos = offset;

  for (const field of fields) {
    const flag = buf[pos];
    if (flag === FLAG_NULL) {
      pos += 1;
      continue;
    }
    if (flag !== FLAG_PRESENT) {
      throw new Error(`OZD field ${field.name} has an unknown flag`);
    }

    let length: number;
    let headerLength: number;
    switch (field.type) {
      case TYPE_INT:
        length = buf[pos + 1]!;
        headerLength = 2;
        break;
      case TYPE_BINARY:
        length = buf.readUIntBE(pos + 1, 3);
        headerLength = 4;
        break;
      case TYPE_NUMBER:
      case TYPE_STRING:
        length = buf.readUInt16BE(pos + 1);
        headerLength = 3;
        break;
      default:
        throw new Error(`OZD field ${field.name} has an unknown type`);
    }

    const start = pos + headerLength;
    const end = start + length;
    if (end > buf.length) {
      throw new Error('OZD data module is truncated');
    }
    if (selectedFields?.has(field.name)) {
      row[field.name] = buf.subarray(start, end).toString('utf8');
    }
    pos = end;
  }

  return { row, end: pos };
}

export function readDataModule(buf: Buffer): Map<string, Array<DataModuleRow>> {
  const { datasets, offset } = readSchema(buf);
  const locations = readDirectory(buf, offset);
  const recordAreaStart = buf.length - buf.readUInt32BE(offset);

  const tables = new Map<string, Array<DataModuleRow>>();
  let next = 0;

  for (const dataset of datasets) {
    const rows: Array<DataModuleRow> = [];

    while (next < locations.length) {
      const location = locations[next]!;
      const start = recordAreaStart + location.offset;
      let decoded: { row: DataModuleRow; end: number };
      try {
        decoded = readRow(buf, start, dataset.fields, CERTIFICATE_FIELDS.get(dataset.name));
      } catch {
        break;
      }
      if (decoded.end - start !== location.size) {
        break;
      }
      rows.push(decoded.row);
      next++;
    }

    tables.set(dataset.name, rows);
  }

  if (next !== locations.length) {
    throw new Error('OZD data module left rows unassigned');
  }

  return tables;
}

function readZipEntry(zip: Buffer, wanted: string): Buffer {
  const endOfCentralDirectory = zip.lastIndexOf(zipSignature(ZIP_END_OF_CENTRAL_DIRECTORY));
  if (endOfCentralDirectory < 0) {
    throw new Error('OZD container has no ZIP directory');
  }

  const entryCount = zip.readUInt16LE(endOfCentralDirectory + 10);
  let offset = zip.readUInt32LE(endOfCentralDirectory + 16);

  for (let i = 0; i < entryCount; i++) {
    if (zip.readUInt32LE(offset) !== ZIP_CENTRAL_DIRECTORY_HEADER) {
      throw new Error('OZD container has a malformed ZIP directory');
    }
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localHeaderOffset = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString();

    if (name === wanted) {
      if (zip.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_FILE_HEADER) {
        throw new Error('OZD container has a malformed ZIP entry');
      }
      const start = localHeaderOffset
        + 30
        + zip.readUInt16LE(localHeaderOffset + 26)
        + zip.readUInt16LE(localHeaderOffset + 28);
      const data = zip.subarray(start, start + compressedSize);
      return method === 8 ? inflateRawSync(data) : data;
    }

    offset += 46 + nameLength + extraLength + commentLength;
  }

  throw new Error('OZD container has no data module');
}

export function readOriginal(ozd: Buffer): Map<string, Array<DataModuleRow>> {
  const zipStart = ozd.indexOf(zipSignature(ZIP_LOCAL_FILE_HEADER));
  if (ozd.toString('utf8', 0, 3) !== 'OZD' || zipStart < 0) {
    throw new Error('not an OZD document');
  }
  return readDataModule(readZipEntry(ozd.subarray(zipStart), ZIP_ENTRY));
}
