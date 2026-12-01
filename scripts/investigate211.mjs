#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { SldprtContainerParser } from '../dist/parser/SldprtContainerParser.js';
import { ParasolidParser } from '../dist/parser/ParasolidParser.js';
import { readNativeRecords } from '../dist/parser/ParasolidNativeReader.js';

const file = process.argv[2];
if (!file) throw new Error('Usage: node scripts/investigate211.mjs part.SLDPRT');
const extraction = SldprtContainerParser.extractParasolid(readFileSync(file));
if (!extraction) throw new Error('No Parasolid stream found.');
const bytes = extraction.data;
let cursor = 2;
function text() {
    if (cursor + 4 > bytes.length) throw new Error('Incomplete transmit header.');
    const length = bytes.readUInt32BE(cursor);
    cursor += 4;
    if (length > bytes.length - cursor) throw new Error('Incomplete transmit header text.');
    const value = bytes.toString('ascii', cursor, cursor + length);
    cursor += length;
    return value;
}
const description = text();
const schema = text();
const maximumType = schema.split('_').length === 4 ? bytes.readUInt16BE(cursor) : null;
if (maximumType !== null) cursor += 2;
const flags = bytes.readUInt32BE(cursor);
cursor += 4;
const parser = new ParasolidParser(bytes);
const native = readNativeRecords(bytes);
const counts = {};
for (const node of native.nodes.values()) counts[node.kind] = (counts[node.kind] ?? 0) + 1;
console.log(JSON.stringify({
    file,
    bytes: bytes.length,
    description,
    schema,
    maximumType,
    flags,
    bodyOffset: cursor,
    bodyPrefix: bytes.subarray(cursor, cursor + 96).toString('hex'),
    scannedFirstEntity: parser.parseSchemaMetadata()?.firstEntityOffset,
    nativeEnd: native.endOffset,
    trailingBytes: bytes.length - native.endOffset,
    counts,
    topology: [...native.nodes.values()].filter(node => node.kind >= 12 && node.kind <= 19).map(node => ({
        kind: node.kind,
        index: node.index,
        fields: Object.fromEntries([...node.fields].map(([name]) => [name, node.reference(name) ?? node.scalar(name)])),
    })),
    geometry: [...native.nodes.values()].filter(node => [29, 30, 31, 50, 51, 52, 53, 54, 133].includes(node.kind)).map(node => ({
        kind: node.kind,
        index: node.index,
        fields: Object.fromEntries([...node.fields].map(([name]) => [name, node.vector(name) ?? node.reference(name) ?? node.scalar(name)])),
    })),
}, null, 2));