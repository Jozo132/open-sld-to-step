#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const sourcePath = process.argv[2];
if (!sourcePath) throw new Error('Usage: node scripts/generate-parasolid-schema.mjs /path/to/cadmpeg/crates/cadmpeg-parasolid/src/records/base.rs');
const source = readFileSync(sourcePath, 'utf8');
const codes = { Byte: 'u', Char: 'c', Logical: 'l', Short: 'n', Word: 'w', Integer: 'd', Pointer: 'p', Real: 'f', Interval: 'i', Vector: 'v', Box: 'b', Hvec: 'h' };
const definitions = new Map();
const fieldPattern = /BorrowedField::new\(\s*"([^"]+)",\s*DataType::(\w+)(?:\(b'([^']+)'\))?,\s*(\d+),\s*(\d+),\s*(true|false),?\s*\)/g;
for (const match of source.matchAll(/const (FIELDS_\d+_\d+): \[BorrowedField<'static>; (\d+)\] =\s*\[([\s\S]*?)\];/g)) {
    const fields = [...match[3].matchAll(fieldPattern)].map(field => {
        const code = codes[field[2]] ?? (field[2] === 'Unestablished' ? field[3] : undefined);
        if (!code) throw new Error(`Unknown field type in ${match[1]}`);
        return [field[1], code, Number(field[4]), Number(field[5]), field[6] === 'true'];
    });
    if (fields.length !== Number(match[2]) || match[3].replace(fieldPattern, '').replace(/[\s,]/g, '') !== '') {
        throw new Error(`Cannot completely read ${match[1]}`);
    }
    definitions.set(match[1], fields);
}
if (definitions.size === 0) throw new Error('No base field definitions found.');
const versions = {};
for (const match of source.matchAll(/\(BaseVersion::V(\d+), (\d+)\) => &(FIELDS_\d+_\d+)/g)) {
    if (!definitions.has(match[3])) throw new Error(`Missing definition ${match[3]}`);
    (versions[match[1]] ??= {})[match[2]] = match[3];
}
if (!versions[11004] || !versions[13006]) throw new Error('Both supported base schemas are required.');
const lines = [
    "export type NativeField = readonly [name: string, type: string, pointerClass: number, extent: number, transmit: boolean];",
    `export const nativeSchemaSourceSha256 = '${createHash('sha256').update(source).digest('hex')}';`,
    'const fields: Record<string, readonly NativeField[]> = {',
];
for (const [name, fields] of definitions) {
    lines.push(`    ${name}: [`);
    for (const field of fields) lines.push(`        ${JSON.stringify(field)},`);
    lines.push('    ],');
}
lines.push('};', 'export const nativeBaseSchemas: Record<number, Record<number, readonly NativeField[]>> = {');
for (const [version, entries] of Object.entries(versions)) {
    lines.push(`    ${version}: {`);
    for (const [kind, name] of Object.entries(entries)) lines.push(`        ${kind}: fields.${name},`);
    lines.push('    },');
}
lines.push('};', '');
writeFileSync(fileURLToPath(new URL('../src/parser/ParasolidNativeSchema.ts', import.meta.url)), lines.join('\n'));
console.log(`Generated ${definitions.size} field lists for ${Object.keys(versions).length} base schemas.`);