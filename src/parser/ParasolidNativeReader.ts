import { Buffer } from 'node:buffer';
import { nativeBaseSchemas, type NativeField } from './ParasolidNativeSchema.js';

export class NativeReadError extends Error {
    constructor(message: string, readonly offset: number) {
        super(`${message} at byte ${offset}`);
        this.name = 'NativeReadError';
    }
}

export class NativeCursor {
    offset = 0;
    constructor(readonly bytes: Buffer) {}
    take(length: number): Buffer {
        if (!Number.isSafeInteger(length) || length < 0 || length > this.bytes.length - this.offset) {
            throw new NativeReadError('Incomplete native field', this.offset);
        }
        const value = this.bytes.subarray(this.offset, this.offset + length);
        this.offset += length;
        return value;
    }
    byte(): number { return this.take(1)[0]; }
    word(): number { return this.take(2).readUInt16BE(); }
    integer(): number { return this.take(4).readUInt32BE(); }
    reference(): number {
        const first = this.take(2).readInt16BE();
        if (first === 0 || first === -32768) throw new NativeReadError('Unsupported native index', this.offset - 2);
        if (first > 0) return first;
        const quotient = this.take(2).readInt16BE();
        if (quotient <= 0) throw new NativeReadError('Unsupported extended native index', this.offset - 4);
        return quotient * 32767 - first;
    }
    text(): string {
        const value = this.take(this.byte());
        if (value.some(byte => byte < 32 || byte > 126)) throw new NativeReadError('Non-ASCII schema name', this.offset);
        return value.toString('ascii');
    }
}

interface FieldValue {
    type: string;
    count: number;
    bytes: Buffer;
}

export class NativeNode {
    constructor(
        readonly kind: number,
        readonly index: number,
        readonly offset: number,
        readonly end: number,
        readonly fields: ReadonlyMap<string, FieldValue>,
    ) {}
    reference(name: string): number | undefined {
        const field = this.fields.get(name);
        if (field?.type !== 'p' || field.count !== 1) return undefined;
        return new NativeCursor(field.bytes).reference();
    }
    scalar(name: string): number | undefined {
        const field = this.fields.get(name);
        if (!field || field.count !== 1) return undefined;
        const bytes = field.bytes;
        switch (field.type) {
            case 'u': case 'c': case 'l': return bytes[0];
            case 'n': case 'w': return bytes.readUInt16BE();
            case 'd': return bytes.readUInt32BE();
            case 'f': return bytes.readDoubleBE();
            default: return undefined;
        }
    }
    vector(name: string): [number, number, number] | undefined {
        const field = this.fields.get(name);
        if (!field || field.type !== 'v' || field.count !== 1) return undefined;
        return [field.bytes.readDoubleBE(), field.bytes.readDoubleBE(8), field.bytes.readDoubleBE(16)];
    }
}

function descriptor(cursor: NativeCursor): NativeField {
    const name = cursor.text();
    const pointerClass = cursor.word();
    const extent = cursor.reference() - 1;
    const type = pointerClass === 0 ? cursor.text() : 'p';
    if (!['u', 'c', 'l', 'n', 'w', 'd', 'p', 'f', 'i', 'v', 'b', 'h', 'q', 't'].includes(type)) {
        throw new NativeReadError('Unsupported schema field type', cursor.offset);
    }
    const transmit = extent === 1 ? cursor.byte() : 1;
    if (transmit > 1) throw new NativeReadError('Unsupported transmit flag', cursor.offset);
    return [name, type, pointerClass, extent, transmit === 1];
}

function definition(cursor: NativeCursor, base: readonly NativeField[] | undefined): readonly NativeField[] {
    const count = cursor.byte();
    if (count === 255) {
        if (!base) throw new NativeReadError('Schema match without a base definition', cursor.offset);
        return base;
    }
    const fields: NativeField[] = [];
    if (!base) {
        cursor.text();
        cursor.text();
        for (let index = 0; index < count; index++) fields.push(descriptor(cursor));
    } else {
        let baseIndex = 0;
        for (let operations = 0; ; operations++) {
            if (operations > 1024) throw new NativeReadError('Schema edit limit exceeded', cursor.offset);
            const operation = cursor.byte();
            if (operation === 90) break;
            if (operation === 67 || operation === 68) {
                const field = base[baseIndex++];
                if (!field) throw new NativeReadError('Schema edit exceeds base fields', cursor.offset);
                if (operation === 67) fields.push(field);
            } else if ((operation === 73 && baseIndex < base.length) || (operation === 65 && baseIndex === base.length)) {
                fields.push(descriptor(cursor));
            } else {
                throw new NativeReadError('Unsupported schema edit', cursor.offset - 1);
            }
            if (fields.length > count) throw new NativeReadError('Schema edit exceeds declared count', cursor.offset);
        }
    }
    if (fields.length !== count || new Set(fields.map(field => field[0])).size !== fields.length) {
        throw new NativeReadError('Schema field count or names disagree', cursor.offset);
    }
    return fields;
}

export interface NativeRecordStream {
    description: string;
    schema: string;
    bodyOffset: number;
    endOffset: number;
    nodes: ReadonlyMap<number, NativeNode>;
}

export function readNativeRecords(bytes: Buffer): NativeRecordStream {
    if (bytes.length > 64 * 1024 * 1024) throw new NativeReadError('Native stream size limit exceeded', 0);
    const cursor = new NativeCursor(bytes);
    if (cursor.take(2).toString('ascii') !== 'PS') throw new NativeReadError('No native transmit header', 0);
    const headerText = (limit: number): string => {
        const length = cursor.integer();
        if (length > limit) throw new NativeReadError('Transmit header text limit exceeded', cursor.offset);
        return cursor.take(length).toString('ascii');
    };
    const description = headerText(4096);
    if (!description.startsWith(': TRANSMIT FILE (partition)') && !description.startsWith(': TRANSMIT FILE created ')) {
        throw new NativeReadError('Unsupported native stream role', cursor.offset);
    }
    const schema = headerText(256);
    const match = /^SCH_\d+_(\d+)(?:_(\d+))?$/.exec(schema);
    const base = match ? nativeBaseSchemas[Number(match[2] ?? match[1])] : undefined;
    if (!base) throw new NativeReadError('Unsupported native base schema', cursor.offset);
    const embedded = match![2] !== undefined;
    const maximum = embedded ? cursor.word() : Math.max(...Object.keys(base).map(Number));
    if (maximum > 4096 || cursor.integer() !== 0) throw new NativeReadError('Unsupported native header fields', cursor.offset);
    const bodyOffset = cursor.offset;
    const schemas = new Map<number, readonly NativeField[]>();
    const nodes = new Map<number, NativeNode>();
    const widths: Record<string, number> = { u: 1, c: 1, l: 1, n: 2, w: 2, d: 4, f: 8, i: 16, v: 24, h: 24, b: 48 };
    for (;;) {
        const start = cursor.offset;
        const kind = cursor.word();
        if (kind === 1) {
            if (cursor.reference() !== 1) throw new NativeReadError('Native terminator has a non-null index', start);
            return { description, schema, bodyOffset, endOffset: cursor.offset, nodes };
        }
        if (kind < 2 || kind > maximum) throw new NativeReadError('Unsupported native node type', start);
        let fields = schemas.get(kind);
        if (!fields) {
            fields = embedded ? definition(cursor, base[kind]) : base[kind];
            if (!fields) throw new NativeReadError('No native field definition', start);
            schemas.set(kind, fields);
        }
        const variableCount = fields.some(field => field[3] === 1) ? cursor.integer() : 0;
        const index = cursor.reference();
        if (index === 1 || nodes.has(index)) throw new NativeReadError('Duplicate or null native identity', start);
        const values = new Map<string, FieldValue>();
        for (const [name, type, , extent, transmit] of fields) {
            const count = transmit ? (extent === 1 ? variableCount : Math.max(extent, 1)) : 0;
            const offset = cursor.offset;
            if (type === 'p') {
                if (count > (bytes.length - offset) / 2) throw new NativeReadError('Native pointer count exceeds available bytes', offset);
                for (let item = 0; item < count; item++) cursor.reference();
            } else if (count > 0) {
                const width = widths[type];
                if (!width) throw new NativeReadError('Native scalar type is not supported yet', offset);
                cursor.take(count * width);
            }
            values.set(name, { type, count, bytes: bytes.subarray(offset, cursor.offset) });
        }
        nodes.set(index, new NativeNode(kind, index, start, cursor.offset, values));
        if (nodes.size > 200000) throw new NativeReadError('Native node count limit exceeded', start);
    }
}