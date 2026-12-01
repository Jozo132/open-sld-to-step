/// <reference types="jest" />
/// <reference types="node" />
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeCursor, NativeNode, NativeReadError, readNativeRecords } from '../src/parser/ParasolidNativeReader.js';
import { nativeBaseSchemas } from '../src/parser/ParasolidNativeSchema.js';
import { parseNativeTopology } from '../src/parser/ParasolidNativeTopology.js';
import { fitNativeBlend, readNativeBlend } from '../src/parser/ParasolidNativeBlend.js';
import { evaluateNativeCurve, projectNativeSurface } from '../src/parser/ParasolidNativeEvaluation.js';
import { readNativeIntersectionUv, refineNativeChart, reuseNativeClosedTrack } from '../src/parser/ParasolidNativeIntersection.js';
import { fitNativeSurfaceCurve } from '../src/parser/ParasolidNativeSurfaceCurve.js';
import { ParasolidToStepMapper } from '../src/step/ParasolidToStepMapper.js';
import { isShellTopologicallyClosed } from '../src/step/validateTopology.js';
import { convertSldprtToStep } from '../src/step/convertSldprtToStep.js';
import { compareMeasurements } from '../scripts/validate-interop.mjs';

function word(value: number): Buffer {
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16BE(value);
    return bytes;
}
function integer(value: number): Buffer {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
}
function real(value: number): Buffer {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    return bytes;
}
function stream(records: Buffer[], embedded = false): Buffer {
    const description = Buffer.from(': TRANSMIT FILE (partition)');
    const schema = Buffer.from(embedded ? 'SCH_1_1_13006' : 'SCH_1_13006');
    return Buffer.concat([
        Buffer.from('PS'), integer(description.length), description, integer(schema.length), schema,
        ...(embedded ? [word(300)] : []), integer(0), ...records, word(1), word(1),
    ]);
}
function point(index: number, firstUse = false): Buffer {
    return Buffer.concat([word(29), ...(firstUse ? [Buffer.from([255])] : []), word(index), integer(7),
        word(1), word(1), word(1), word(1), real(0.01), real(-0.02), real(0.03)]);
}

describe('native schema framing', () => {
    it('decodes small and extended biased references without fixed-width assumptions', () => {
        const cursor = new NativeCursor(Buffer.from([0, 1, 0, 2, 255, 254, 0, 1]));
        expect(cursor.reference()).toBe(1);
        expect(cursor.reference()).toBe(2);
        expect(cursor.reference()).toBe(32769);
        expect(cursor.offset).toBe(8);
    });

    it('frames exact point fields and preserves shared pointer identities', () => {
        const parsed = readNativeRecords(stream([point(2)]));
        const node = parsed.nodes.get(2)!;
        expect(node.kind).toBe(29);
        expect(node.reference('owner')).toBe(1);
        expect(node.scalar('node_id')).toBe(7);
        expect(node.vector('pvec')).toEqual([0.01, -0.02, 0.03]);
        expect(parsed.nodes.size).toBe(1);
    });

    it('reads a first-use schema match once, not before every instance', () => {
        const parsed = readNativeRecords(stream([point(2, true), point(3)], true));
        expect([...parsed.nodes.keys()]).toEqual([2, 3]);
    });

    it('accounts for extended references inside fields before reading geometric doubles', () => {
        const record = Buffer.concat([word(29), word(2), integer(7), word(1), Buffer.from([255, 254, 0, 1]),
            word(1), word(1), real(1), real(2), real(3)]);
        const point = readNativeRecords(stream([record])).nodes.get(2)!;
        expect(point.reference('owner')).toBe(32769);
        expect(point.vector('pvec')).toEqual([1, 2, 3]);
    });

    it('frames appended nontransmitted variable fields without consuming phantom data', () => {
        const field = Buffer.concat([Buffer.from([7]), Buffer.from('ignored'), word(0), word(2), Buffer.from([1, 102, 0])]);
        const base = point(2).subarray(2);
        const record = Buffer.concat([word(29), Buffer.from([7]), Buffer.from('CCCCCCA'), field, Buffer.from('Z'), integer(0xffffffff), base]);
        const parsed = readNativeRecords(stream([record], true));
        expect(parsed.nodes.get(2)!.vector('pvec')).toEqual([0.01, -0.02, 0.03]);
        expect(parsed.nodes.get(2)!.fields.get('ignored')!.count).toBe(0);
    });

    it('reads custom schema types with their own field definitions', () => {
        const record = Buffer.concat([word(299), Buffer.from([1, 4]), Buffer.from('test'), Buffer.from([0, 5]),
            Buffer.from('value'), word(0), word(1), Buffer.from([1, 102]), word(2), real(42)]);
        expect(readNativeRecords(stream([record], true)).nodes.get(2)!.scalar('value')).toBe(42);
    });

    it('supports field deletion without treating edit bytes as nodes', () => {
        const record = Buffer.concat([word(29), Buffer.from([5]), Buffer.from('CDCCCCZ'), word(2), integer(7),
            word(1), word(1), word(1), real(0), real(0), real(0)]);
        const parsed = readNativeRecords(stream([record], true));
        expect(parsed.nodes.get(2)!.reference('attributes_features')).toBeUndefined();
        expect(parsed.nodes.get(2)!.vector('pvec')).toEqual([0, 0, 0]);
    });

    it('rejects duplicate identities and every truncated prefix', () => {
        expect(() => readNativeRecords(stream([point(2), point(2)]))).toThrow('Duplicate');
        const bytes = stream([point(2)]);
        for (let length = 0; length < bytes.length; length++) {
            expect(() => readNativeRecords(bytes.subarray(0, length))).toThrow(NativeReadError);
        }
    });

    it('rejects hostile variable counts before allocating or reading arrays', () => {
        expect(() => readNativeRecords(stream([Buffer.concat([word(83), integer(0xffffffff), word(2)])]))).toThrow('Incomplete');
        expect(() => readNativeRecords(Buffer.concat([Buffer.from('PS'), integer(0xffffffff)]))).toThrow('header text limit');
    });
});

type TestNode = { kind: number; index: number; values: Record<string, number | number[]> };

describe('native intersection parameter caches', () => {
    function fixture(uvType: number, startType: number, endType: number, rows: number[][]): TestNode[] {
        return [
            { kind: 38, index: 2, values: { chart: 3, intersection_data: 4, start: 5, end: 6, surface: [7, 8] } },
            { kind: 40, index: 3, values: { chart_count: 2, hvec: [0, 0, 0, 1, 1, 1] } },
            { kind: 204, index: 4, values: { uv_type: uvType, values: rows.flat() } },
            { kind: 41, index: 5, values: { type: startType, hvec: startType === 84 ? [0, 0, 0, 1, 0, 0] : [0, 0, 0] } },
            { kind: 41, index: 6, values: { type: endType, hvec: endType === 84 ? [1, 1, 1, 1, 0, 0] : [1, 1, 1] } },
            { kind: 50, index: 7, values: {} }, { kind: 51, index: 8, values: {} },
        ];
    }
    const decode = (records: TestNode[]) => {
        const nodes = new Map<number, NativeNode>();
        for (const record of records) {
            const fields = new Map<string, { type: string; count: number; bytes: Buffer }>();
            for (const [name, value] of Object.entries(record.values)) {
                const values = Array.isArray(value) ? value : [value];
                const pointer = ['chart', 'intersection_data', 'start', 'end', 'surface'].includes(name);
                const type = pointer ? 'p' : name === 'hvec' ? 'h' : name === 'chart_count' ? 'd' : ['type', 'uv_type'].includes(name) ? 'u' : 'f';
                const bytes = Buffer.concat(values.map(value => pointer ? word(value) : type === 'd' ? integer(value) : type === 'u' ? Buffer.from([value]) : real(value)));
                fields.set(name, { type, count: name === 'hvec' ? values.length / 3 : values.length, bytes });
            }
            nodes.set(record.index, new NativeNode(record.kind, record.index, 0, 0, fields));
        }
        return readNativeIntersectionUv(nodes.get(2)!, nodes);
    };
    it('decodes both support UV pairs with bracketed T limits and unchanged source units', () => {
        const rows = [[-0.1, 0.002, 7 * Math.PI, -0.003], [0.2, 0.004, 8 * Math.PI, -0.005],
            [0.6, 0.007, 9 * Math.PI, -0.008], [0.9, 0.01, 10 * Math.PI, -0.011]];
        const result = decode(fixture(4, 84, 84, rows))!;
        expect(result.surfaces).toEqual([7, 8]);
        expect(result.chartSamples).toEqual(rows.slice(1, 3).map(row => ({ first: row.slice(0, 2), second: row.slice(2) })));
        expect(result.startLimit).toEqual({ first: rows[0].slice(0, 2), second: rows[0].slice(2) });
        expect(result.endLimit).toEqual({ first: rows[3].slice(0, 2), second: rows[3].slice(2) });
    });
    it('distinguishes first-only and second-only UVs for every admitted limit placement', () => {
        for (const uvType of [2, 3]) for (const [start, end] of [[76, 76], [72, 72], [76, 84], [84, 76], [84, 84]]) {
            const rows = [[0.1, -0.002], [0.3, -0.004]];
            if (start === 84) rows.unshift([-0.01, -0.001]);
            if (end === 84) rows.push([0.5, -0.006]);
            const result = decode(fixture(uvType, start, end, rows))!;
            const expected = rows.slice(start === 84 ? 1 : 0, start === 84 ? 3 : 2);
            expect(result.chartSamples.map(sample => uvType === 2 ? sample.first : sample.second)).toEqual(expected);
            expect(result.chartSamples.every(sample => uvType === 2 ? sample.second === undefined : sample.first === undefined)).toBe(true);
            expect(Boolean(result.startLimit)).toBe(start === 84);
            expect(Boolean(result.endLimit)).toBe(end === 84);
        }
    });
    it('preserves endpoint roundoff instead of snapping native parameters to a guessed domain', () => {
        const result = decode(fixture(3, 84, 84, [[-5e-15, 0], [0.2, 0], [0.8, 0], [1 + 5e-15, 0]]))!;
        expect(result.startLimit!.second![0]).toBe(-5e-15);
        expect(result.endLimit!.second![0]).toBe(1 + 5e-15);
    });
    it('rejects row mismatches, missing supports, non-finite UVs and malformed T limits', () => {
        expect(() => decode(fixture(4, 84, 84, [[0, 0, 0, 0], [1, 1, 1, 1]]))).toThrow('rows disagree');
        for (const value of [NaN, Infinity, -31415800000000]) expect(() => decode(fixture(2, 76, 76, [[value, 0], [1, 1]]))).toThrow('UV value');
        const missing = fixture(2, 76, 76, [[0, 0], [1, 1]]);
        missing[0].values.surface = [7, 99];
        expect(() => decode(missing)).toThrow('Unresolved native intersection UV support');
        const malformed = fixture(2, 84, 76, [[0, 0], [0.5, 0.5], [1, 1]]);
        malformed[3].values.hvec = [0, 0, 0];
        expect(() => decode(malformed)).toThrow('T-limit parameter layout');
        const oversized = fixture(2, 76, 76, [[0, 0], [1, 1]]);
        oversized[1].values.chart_count = 4097;
        expect(() => decode(oversized)).toThrow('sample count');
    });
    it('leaves absent caches and unobserved encodings undecoded', () => {
        const absent = fixture(2, 76, 76, [[0, 0], [1, 1]]);
        absent[0].values.intersection_data = 1;
        expect(decode(absent)).toBeUndefined();
        delete absent[0].values.intersection_data;
        expect(decode(absent)).toBeUndefined();
        expect(decode(fixture(1, 76, 76, [[0, 0], [1, 1]]))).toBeUndefined();
        expect(decode(fixture(2, 66, 76, [[0, 0], [1, 1]]))).toBeUndefined();
    });
});

function nativeFixture(nodes: TestNode[]): Buffer {
    return stream(nodes.map(node => {
        const fields = nativeBaseSchemas[13006][node.kind];
        const variable = fields.find(field => field[3] === 1);
        const variableCount = variable ? ((node.values[variable[0]] as number[] | undefined)?.length ?? 0) / (['h', 'v'].includes(variable[1]) ? 3 : 1) : 0;
        const body = fields.map(([name, type, , extent, transmit]) => {
            if (!transmit) return Buffer.alloc(0);
            const count = extent === 1 ? variableCount : Math.max(extent, 1);
            const width = ['v', 'h'].includes(type) ? 3 : 1;
            const value = node.values[name];
            const values = Array.isArray(value) ? value : Array<number>(count * width).fill(value ?? (type === 'p' ? 1 : type === 'c' ? 43 : 0));
            if (values.length !== count * width) throw new Error('test fixture field count mismatch');
            if (type === 'p' || type === 'n' || type === 'w') return Buffer.concat(values.map(word));
            if (type === 'd') return Buffer.concat(values.map(integer));
            if (type === 'f' || type === 'v' || type === 'h') return Buffer.concat(values.map(real));
            if (type === 'c' || type === 'u' || type === 'l') return Buffer.from(values);
            throw new Error(`unsupported test field ${type}`);
        });
        return Buffer.concat([word(node.kind), ...(variable ? [integer(variableCount)] : []), word(node.index), ...body]);
    }));
}

function cylinderNodes(): TestNode[] {
    return [
        { kind: 101, index: 2, values: { body: 3 } },
        { kind: 12, index: 3, values: { highest_node_id: 100, owner: 2, body_type: 1, shell: 4, region: 5 } },
        { kind: 13, index: 4, values: { body: 3, face: 10, region: 5 } },
        { kind: 19, index: 5, values: { body: 3, shell: 4, type: 83 } },
        { kind: 14, index: 10, values: { next: 11, loop: 30, shell: 4, surface: 20 } },
        { kind: 14, index: 11, values: { previous: 10, next: 12, loop: 31, shell: 4, surface: 21 } },
        { kind: 14, index: 12, values: { previous: 11, loop: 32, shell: 4, surface: 22 } },
        { kind: 50, index: 20, values: { pvec: [0, 0, 0.001], normal: [0, 0, 1], x_axis: [1, 0, 0] } },
        { kind: 50, index: 21, values: { pvec: [0, 0, 0], normal: [0, 0, -1], x_axis: [1, 0, 0] } },
        { kind: 51, index: 22, values: { pvec: [0, 0, 0], axis: [0, 0, 1], x_axis: [1, 0, 0], radius: 0.002 } },
        { kind: 15, index: 30, values: { face: 10, halfedge: 70 } },
        { kind: 15, index: 31, values: { face: 11, halfedge: 71 } },
        { kind: 15, index: 32, values: { face: 12, halfedge: 72, next: 33 } },
        { kind: 15, index: 33, values: { face: 12, halfedge: 73 } },
        { kind: 31, index: 40, values: { centre: [0, 0, 0.001], normal: [0, 0, 1], x_axis: [1, 0, 0], radius: 0.002 } },
        { kind: 31, index: 41, values: { centre: [0, 0, 0], normal: [0, 0, 1], x_axis: [1, 0, 0], radius: 0.002 } },
        { kind: 16, index: 50, values: { owner: 3, curve: 40, halfedge: 70 } },
        { kind: 16, index: 51, values: { owner: 3, curve: 41, halfedge: 71 } },
        { kind: 17, index: 70, values: { loop: 30, edge: 50, other: 72, forward: 70, backward: 70 } },
        { kind: 17, index: 71, values: { loop: 31, edge: 51, other: 73, forward: 71, backward: 71, sense: 45 } },
        { kind: 17, index: 72, values: { loop: 32, edge: 50, other: 70, forward: 72, backward: 72, sense: 45 } },
        { kind: 17, index: 73, values: { loop: 33, edge: 51, other: 71, forward: 73, backward: 73 } },
    ];
}

function tetrahedronNodes(): TestNode[] {
    const positions = [[0, 0, 0], [0.001, 0, 0], [0, 0.001, 0], [0, 0, 0.001]];
    const triangles = [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]];
    const nodes: TestNode[] = [
        { kind: 101, index: 2, values: { body: 3 } },
        { kind: 12, index: 3, values: { highest_node_id: 1000, owner: 2, body_type: 1, shell: 4, region: 5 } },
        { kind: 13, index: 4, values: { body: 3, face: 100, region: 5 } },
        { kind: 19, index: 5, values: { body: 3, shell: 4, type: 83 } },
    ];
    for (const [index, position] of positions.entries()) {
        nodes.push({ kind: 18, index: 20 + index, values: { point: 30 + index, owner: 3 } });
        nodes.push({ kind: 29, index: 30 + index, values: { pvec: position, owner: 3 } });
    }
    const uses = new Map<string, { fin: TestNode; edge: number; curve: number }>();
    for (const [faceIndex, triangle] of triangles.entries()) {
        const [first, second, third] = triangle.map(index => positions[index]);
        const firstSide = second.map((value, index) => value - first[index]);
        const secondSide = third.map((value, index) => value - first[index]);
        const cross = [firstSide[1] * secondSide[2] - firstSide[2] * secondSide[1],
            firstSide[2] * secondSide[0] - firstSide[0] * secondSide[2],
            firstSide[0] * secondSide[1] - firstSide[1] * secondSide[0]];
        nodes.push({ kind: 14, index: 100 + faceIndex, values: {
            shell: 4, loop: 120 + faceIndex, surface: 110 + faceIndex,
            previous: faceIndex === 0 ? 1 : 99 + faceIndex, next: faceIndex === 3 ? 1 : 101 + faceIndex,
        } });
        nodes.push({ kind: 50, index: 110 + faceIndex, values: {
            pvec: first, normal: cross.map(value => value / Math.hypot(...cross)),
            x_axis: firstSide.map(value => value / Math.hypot(...firstSide)),
        } });
        nodes.push({ kind: 15, index: 120 + faceIndex, values: { face: 100 + faceIndex, halfedge: 300 + 3 * faceIndex } });
        for (const [side, start] of triangle.entries()) {
            const end = triangle[(side + 1) % 3];
            const key = [start, end].sort().join(':');
            const previous = uses.get(key);
            const fin: TestNode = { kind: 17, index: 300 + 3 * faceIndex + side, values: {
                vertex: 20 + end, loop: 120 + faceIndex,
                forward: 300 + 3 * faceIndex + (side + 1) % 3,
                backward: 300 + 3 * faceIndex + (side + 2) % 3,
            } };
            if (previous) {
                previous.fin.values.other = fin.index;
                Object.assign(fin.values, { other: previous.fin.index, edge: previous.edge, sense: 45 });
            } else {
                const edge = 200 + uses.size;
                const curve = 210 + uses.size;
                const delta = positions[end].map((value, index) => value - positions[start][index]);
                fin.values.edge = edge;
                nodes.push({ kind: 16, index: edge, values: { owner: 3, halfedge: fin.index, curve } });
                nodes.push({ kind: 30, index: curve, values: {
                    pvec: positions[start], direction: delta.map(value => value / Math.hypot(...delta)),
                } });
                uses.set(key, { fin, edge, curve });
            }
            nodes.push(fin);
        }
    }
    return nodes;
}

function trimmedTetrahedronNodes(): TestNode[] {
    const nodes = tetrahedronNodes();
    nodes.find(node => node.index === 200)!.values.curve = 1200;
    nodes.push({ kind: 133, index: 1200, values: { basis_curve: 210, point_1: [0, 0, 0], point_2: [0, 0.001, 0], parm_1: 0, parm_2: 0.001 } });
    return nodes;
}

function quarterBlendNodes(): TestNode[] {
    const positions = [[0, 0, 0], [0.001, 0, 0], [0, 0.001, 0], [0, 0, 0.002], [0.001, 0, 0.002], [0, 0.001, 0.002]];
    const polygons = [[0, 2, 1], [3, 4, 5], [0, 3, 5, 2], [0, 1, 4, 3], [1, 2, 5, 4]];
    const nodes: TestNode[] = [
        { kind: 101, index: 2, values: { body: 3 } },
        { kind: 12, index: 3, values: { owner: 2, body_type: 1, shell: 4, region: 5 } },
        { kind: 13, index: 4, values: { body: 3, face: 1500, region: 5 } },
        { kind: 19, index: 5, values: { body: 3, shell: 4, type: 83 } },
    ];
    positions.forEach((pvec, index) => {
        nodes.push({ kind: 18, index: 20 + index, values: { point: 30 + index, owner: 3 } });
        nodes.push({ kind: 29, index: 30 + index, values: { pvec, owner: 3 } });
    });
    const uses = new Map<string, { fin: TestNode; edge: number }>();
    polygons.forEach((polygon, face) => {
        const origin = positions[polygon[0]];
        const side = positions[polygon[1]].map((value, index) => value - origin[index]);
        const other = positions[polygon[2]].map((value, index) => value - origin[index]);
        const normal = [side[1] * other[2] - side[2] * other[1], side[2] * other[0] - side[0] * other[2], side[0] * other[1] - side[1] * other[0]];
        nodes.push({ kind: 14, index: 1500 + face, values: { shell: 4, loop: 1550 + face, surface: 1600 + face,
            previous: face === 0 ? 1 : 1499 + face, next: face === 4 ? 1 : 1501 + face } });
        nodes.push({ kind: 15, index: 1550 + face, values: { face: 1500 + face, halfedge: 1900 + face * 8 } });
        nodes.push({ kind: 50, index: 1600 + face, values: { pvec: origin,
            normal: normal.map(value => value / Math.hypot(...normal)), x_axis: side.map(value => value / Math.hypot(...side)) } });
        polygon.forEach((start, index) => {
            const end = polygon[(index + 1) % polygon.length];
            const key = [start, end].sort().join(':');
            const previous = uses.get(key);
            const fin: TestNode = { kind: 17, index: 1900 + face * 8 + index, values: { vertex: 20 + end, loop: 1550 + face,
                forward: 1900 + face * 8 + (index + 1) % polygon.length,
                backward: 1900 + face * 8 + (index + polygon.length - 1) % polygon.length } };
            if (previous) {
                previous.fin.values.other = fin.index;
                Object.assign(fin.values, { other: previous.fin.index, edge: previous.edge, sense: 45 });
            } else {
                const edge = 1700 + uses.size;
                const curve = 1800 + uses.size;
                fin.values.edge = edge;
                nodes.push({ kind: 16, index: edge, values: { owner: 3, halfedge: fin.index, curve } });
                if (key === '1:2' || key === '4:5') {
                    nodes.push({ kind: 31, index: curve, values: { centre: [0, 0, positions[start][2]], normal: [0, 0, 1], x_axis: [1, 0, 0], radius: 0.001, sense: start < end ? 43 : 45 } });
                } else {
                    const delta = positions[end].map((value, axis) => value - positions[start][axis]);
                    nodes.push({ kind: 30, index: curve, values: { pvec: positions[start], direction: delta.map(value => value / Math.hypot(...delta)) } });
                }
                uses.set(key, { fin, edge });
            }
            nodes.push(fin);
        });
    });
    const blend = nodes.find(node => node.index === 1604)!;
    blend.kind = 56;
    Object.assign(blend.values, { blend_type: 82, surface: [2101, 2102], spine: 2100, range: [0.001, 0.001], thumb_weight: [1, 1] });
    nodes.push({ kind: 30, index: 2100, values: { pvec: [0, 0, 0], direction: [0, 0, 1] } });
    nodes.push({ kind: 50, index: 2101, values: { pvec: [0.001, 0, 0], normal: [1, 0, 0], x_axis: [0, 1, 0] } });
    nodes.push({ kind: 50, index: 2102, values: { pvec: [0, 0.001, 0], normal: [0, 1, 0], x_axis: [1, 0, 0] } });
    return nodes;
}

function coneNodes(negative = false): TestNode[] {
    const removed = new Set([12, 22, 33, 41, 51, 73]);
    const nodes = cylinderNodes().filter(node => !removed.has(node.index));
    nodes.find(node => node.index === 11)!.values.next = 1;
    const cone = nodes.find(node => node.index === 21)!;
    cone.kind = 52;
    Object.assign(cone.values, { axis: [0, 0, negative ? -1 : 1], radius: 0,
        sin_half_angle: (negative ? -2 : 2) / Math.sqrt(5), cos_half_angle: 1 / Math.sqrt(5) });
    nodes.find(node => node.index === 31)!.values.next = 32;
    Object.assign(nodes.find(node => node.index === 32)!.values, { face: 11, next: 1 });
    nodes.find(node => node.index === 70)!.values.other = 71;
    Object.assign(nodes.find(node => node.index === 71)!.values, { edge: 50, other: 70 });
    Object.assign(nodes.find(node => node.index === 72)!.values, { sense: 63, edge: 1, other: 1, vertex: 101 });
    nodes.push({ kind: 18, index: 101, values: { owner: 3, point: 102 } });
    nodes.push({ kind: 29, index: 102, values: { owner: 3, pvec: [0, 0, 0] } });
    return nodes;
}

function ellipticalCylinderNodes(): TestNode[] {
    const nodes = cylinderNodes();
    const normal = [-Math.SQRT1_2, 0, Math.SQRT1_2];
    const axis = [Math.SQRT1_2, 0, Math.SQRT1_2];
    Object.assign(nodes.find(node => node.index === 20)!.values, { pvec: [0, 0, 0.004], normal, x_axis: axis });
    const ellipse = nodes.find(node => node.index === 40)!;
    ellipse.kind = 32;
    Object.assign(ellipse.values, { centre: [0, 0, 0.004], normal, x_axis: axis, major_radius: 0.002 * Math.SQRT2, minor_radius: 0.002 });
    return nodes;
}

function intersectionNodes(scale = 10): TestNode[] {
    const nodes = tetrahedronNodes();
    const curve = nodes.find(node => node.kind === 30)!;
    curve.kind = 38;
    Object.assign(curve.values, { surface: [20, 21], chart: 1001, start: 1002, end: 1003 });
    nodes.push({ kind: 40, index: 1001, values: { base_parameter: 2, base_scale: scale, chart_count: 3,
        chordal_error: 0.00001, parameter_error: [-31_415_800_000_000, -31_415_800_000_000],
        hvec: [-0.0001, 0, 0, 0.0005, 0, 0, 0.0011, 0, 0] } });
    nodes.push({ kind: 41, index: 1002, values: { type: 76, hvec: [0, 0, 0] } });
    nodes.push({ kind: 41, index: 1003, values: { type: 84, hvec: [0.001, 0, 0] } });
    return nodes;
}

function closedChartNodes(): TestNode[] {
    const nodes = cylinderNodes();
    const curve = nodes.find(node => node.index === 40)!;
    curve.kind = 38;
    Object.assign(curve.values, { surface: [20, 22], chart: 1001, start: 1002, end: 1003 });
    nodes.push({ kind: 40, index: 1001, values: { base_parameter: 0, base_scale: 1, chart_count: 5,
        chordal_error: 0.001, parameter_error: [-31_415_800_000_000, -31_415_800_000_000],
        hvec: [0.002, 0, 0.001, 0, 0.002, 0.001, -0.002, 0, 0.001, 0, -0.002, 0.001, 0.002, 0, 0.001] } });
    nodes.push({ kind: 41, index: 1002, values: { type: 72, hvec: [0.002, 0, 0.001] } });
    nodes.push({ kind: 41, index: 1003, values: { type: 72, hvec: [0.002, 0, 0.001] } });
    return nodes;
}

function nurbsNodes(rational = false): TestNode[] {
    const nodes = tetrahedronNodes();
    const curve = nodes.find(node => node.kind === 30)!;
    const edge = nodes.find(node => node.kind === 16 && node.values.curve === curve.index)!;
    const fin = nodes.find(node => node.index === edge.values.halfedge)!;
    const other = nodes.find(node => node.index === fin.values.other)!;
    const point = (vertexId: number) => {
        const vertex = nodes.find(node => node.index === vertexId)!;
        return nodes.find(node => node.index === vertex.values.point)!.values.pvec as number[];
    };
    const start = point(other.values.vertex as number);
    const end = point(fin.values.vertex as number);
    const controls = [start, start.map((value, index) => (value + end[index]) / 2), end];
    curve.kind = 134;
    curve.values.nurbs = 1100;
    nodes.push({ kind: 136, index: 1100, values: { degree: 2, n_vertices: 3, vertex_dim: rational ? 4 : 3,
        n_knots: 2, rational: rational ? 1 : 0, bspline_vertices: 1101, knot_mult: 1102, knots: 1103 } });
    nodes.push({ kind: 45, index: 1101, values: { vertices: controls.flatMap((point, index) => {
        const weight = [1, 2, 1][index];
        return rational ? [...point.map(value => value * weight), weight] : point;
    }) } });
    nodes.push({ kind: 127, index: 1102, values: { mult: [3, 3, 0] } });
    nodes.push({ kind: 128, index: 1103, values: { knots: [0, 1, 77] } });
    return nodes;
}

function chartlessQuarterNodes(): TestNode[] {
    const nodes = quarterBlendNodes();
    const arc = nodes.find(node => node.kind === 31 && (node.values.centre as number[])[2] === 0)!;
    arc.kind = 38;
    arc.values = { ...arc.values, surface: [1600, 2200], chart: 1, start: 2201, end: 2202 };
    nodes.push({ kind: 51, index: 2200, values: { pvec: [0, 0, 0], axis: [0, 0, 1], x_axis: [1, 0, 0], radius: 0.001 } });
    nodes.push({ kind: 41, index: 2201, values: { type: 76, hvec: [0.001, 0, 0] } });
    nodes.push({ kind: 41, index: 2202, values: { type: 72, hvec: [0, 0.001, 0] } });
    return nodes;
}

function planarPcurveNodes(rational = false): TestNode[] {
    const nodes = nurbsNodes(rational);
    const curve = nodes.find(node => node.index === 210)!;
    curve.index = 1210;
    nodes.push({ kind: 137, index: 210, values: { surface: 110, b_curve: 1210, tolerance_to_original: 0 } });
    nodes.find(node => node.index === 1100)!.values.vertex_dim = rational ? 3 : 2;
    const controls = nodes.find(node => node.index === 1101)!;
    const values = controls.values.vertices as number[];
    const stride = rational ? 4 : 3;
    controls.values.vertices = [0, 1, 2].flatMap(index => {
        const offset = index * stride;
        return rational ? [values[offset + 1], values[offset], values[offset + 3]] : [values[offset + 1], values[offset]];
    });
    return nodes;
}

function cylindricalPcurveNodes(): TestNode[] {
    const nodes = cylinderNodes();
    const ring = nodes.find(node => node.index === 40)!;
    ring.kind = 137;
    ring.values = { surface: 22, b_curve: 1200, tolerance_to_original: 0 };
    nodes.push({ kind: 134, index: 1200, values: { nurbs: 1201 } });
    nodes.push({ kind: 136, index: 1201, values: { degree: 1, n_vertices: 2, vertex_dim: 2, rational: 0,
        n_knots: 2, bspline_vertices: 1202, knots: 1203, knot_mult: 1204 } });
    nodes.push({ kind: 45, index: 1202, values: { vertices: [0, 0.001, 2 * Math.PI, 0.001] } });
    nodes.push({ kind: 128, index: 1203, values: { knots: [0, 1] } });
    nodes.push({ kind: 127, index: 1204, values: { mult: [2, 2] } });
    return nodes;
}

function nurbsSurfaceNodes(rational = false): TestNode[] {
    const nodes = tetrahedronNodes();
    const surface = nodes.find(node => node.kind === 50)!;
    const origin = surface.values.pvec as number[];
    const axis = surface.values.x_axis as number[];
    const normal = surface.values.normal as number[];
    const cross = [normal[1] * axis[2] - normal[2] * axis[1], normal[2] * axis[0] - normal[0] * axis[2], normal[0] * axis[1] - normal[1] * axis[0]];
    const points = [0, 1].flatMap(u => [0, 1].map(v => origin.map((value, index) => value + 0.002 * (u * axis[index] + v * cross[index]))));
    const values = points.flatMap((point, index) => {
        const weight = [1, 2, 2, 4][index];
        return rational ? [...point.map(value => value * weight), weight] : point;
    });
    surface.kind = 124;
    surface.values.nurbs = 1200;
    nodes.push({ kind: 126, index: 1200, values: { u_degree: 1, v_degree: 1, n_u_vertices: 2, n_v_vertices: 2,
        vertex_dim: rational ? 4 : 3, rational: rational ? 1 : 0, n_u_knots: 2, n_v_knots: 2,
        bspline_vertices: 1201, u_knot_mult: 1202, v_knot_mult: 1203, u_knots: 1204, v_knots: 1205 } });
    nodes.push({ kind: 45, index: 1201, values: { vertices: values } });
    for (const index of [1202, 1203]) nodes.push({ kind: 127, index, values: { mult: [2, 2] } });
    for (const index of [1204, 1205]) nodes.push({ kind: 128, index, values: { knots: [0, 1] } });
    return nodes;
}

describe('native ownership and circular trims', () => {
    it('reuses a closed rational contact track without losing source winding or knot bounds', () => {
        const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1], [1, 0]];
        const track = { id: 2, curveType: 'bspline', params: {
            degree: 2, knots: [0, 0.25, 0.5, 0.75, 1], multiplicities: [3, 2, 2, 2, 3], fitToleranceMm: 1e-8,
            controlPoints: ring.map(([x, y]) => ({ x, y, z: 0 })), weights: ring.map((_, index) => index % 2 ? Math.SQRT1_2 : 1),
        } };
        const points = Array.from({ length: 8 }, (_, index) => ({ x: Math.cos(index * Math.PI / 4), y: Math.sin(index * Math.PI / 4), z: 0 }));
        points.push({ ...points[0] });
        for (const reverse of [false, true]) {
            const chart = { id: 1, curveType: 'bspline', params: { degree: 1, fitToleranceMm: 0.1,
                controlPoints: reverse ? [...points].reverse() : points, knots: points.map((_, index) => 7 + index),
                multiplicities: points.map((_, index) => index === 0 || index === points.length - 1 ? 2 : 1),
            } };
            const result = reuseNativeClosedTrack(chart, track)!;
            expect(result.params).toMatchObject({ degree: 2, source: 'native-closed-blend-contact-track', storedChordalErrorMm: 0.1 });
            const evaluation = evaluateNativeCurve(result);
            expect(evaluation.domain).toEqual([7, 15]);
            expect(evaluation.point(7)).toEqual(evaluation.point(15));
            expect(Math.sign(evaluation.point(7.001)[1])).toBe(reverse ? -1 : 1);
            for (let index = 0; index <= 64; index++) {
                const point = evaluation.point(7 + index / 8);
                expect(Math.hypot(point[0], point[1])).toBeCloseTo(1, 10);
            }
            const open = { ...track, params: { ...track.params, controlPoints: track.params.controlPoints.slice(0, -1) } };
            expect(reuseNativeClosedTrack(chart, open)).toBeUndefined();
            const distant = { ...chart, params: { ...chart.params, controlPoints: chart.params.controlPoints.map(point => ({ ...point, x: point.x * 2, y: point.y * 2 })) } };
            expect(reuseNativeClosedTrack(distant, track)).toBeUndefined();
            const twice = [...chart.params.controlPoints, ...chart.params.controlPoints.slice(1)];
            expect(reuseNativeClosedTrack({ ...chart, params: { ...chart.params, controlPoints: twice, knots: twice.map((_, index) => index) } }, track)).toBeUndefined();
        }
    });
    it('normalizes a signed cone with a reversed axis to the same exact STEP surface and face sense', () => {
        const positive = parseNativeTopology(nativeFixture(coneNodes()));
        const negative = parseNativeTopology(nativeFixture(coneNodes(true)));
        expect(new ParasolidToStepMapper().mapModel(negative)).toEqual(new ParasolidToStepMapper().mapModel(positive));
    });
    it('traces an analytic chartless quarter-circle and rejects a coincident-end ring', () => {
        const nodes = chartlessQuarterNodes();
        const arc = nodes.find(node => node.kind === 38)!;
        const model = parseNativeTopology(nativeFixture(nodes));
        const curve = model.curves.find(curve => curve.id === arc.index)!;
        expect(curve.params).toMatchObject({ degree: 3, source: 'native-traced-intersection' });
        const evaluator = evaluateNativeCurve(curve);
        const domain = evaluator.domain!;
        for (let index = 0; index <= 64; index++) {
            const point = evaluator.point(domain[0] + (domain[1] - domain[0]) * index / 64);
            expect(Math.abs(Math.hypot(point[0], point[1]) - 1)).toBeLessThan(2e-5);
            expect(Math.abs(point[2])).toBeLessThan(1e-10);
        }
        nodes.find(node => node.index === 2202)!.values.hvec = [0.001, 0, 0];
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('could not be traced');
    });
    it('lifts planar polynomial and rational pcurves exactly, preserving their source knots and weights', () => {
        for (const rational of [false, true]) {
            const model = parseNativeTopology(nativeFixture(planarPcurveNodes(rational)));
            const curve = model.curves.find(curve => curve.id === 210)!;
            expect(curve.params).toMatchObject({ degree: 2, source: 'native-planar-pcurve', supportSurface: 110, knots: [0, 1] });
            const evaluator = evaluateNativeCurve(curve);
            expect(evaluator.point(0)).toEqual([0, 0, 0]);
            expect(evaluator.point(0.5)).toEqual([0, 0.5, 0]);
            expect(evaluator.point(1)).toEqual([0, 1, 0]);
        }
    });
    it('composes polynomial and rational UV curves with a cylindrical support in native units', () => {
        for (const rational of [false, true]) {
            const nodes = planarPcurveNodes(rational);
            const support = nodes.find(node => node.index === 110)!;
            support.kind = 51;
            Object.assign(support.values, { pvec: [0, 0, 0], axis: [0, 0, 1], x_axis: [1, 0, 0], radius: 0.001 });
            nodes.find(node => node.index === 1101)!.values.vertices = [0, 0.5, 1].flatMap((fraction, index) => {
                const weight = rational ? 2 ** index : 1;
                const values = [Math.PI / 2 * fraction * weight, 0.001 * fraction * weight];
                return rational ? [...values, weight] : values;
            });
            const model = parseNativeTopology(nativeFixture(nodes));
            const curve = model.curves.find(curve => curve.id === 210)!;
            expect(curve.params).toMatchObject({ degree: 3, source: 'native-surface-pcurve', supportSurface: 110 });
            const evaluation = evaluateNativeCurve(curve);
            expect(evaluation.domain).toEqual([0, 1]);
            for (let sample = 0; sample <= 64; sample++) {
                const parameter = sample / 64;
                const fraction = rational ? 2 * parameter / (1 + parameter) : parameter;
                const expected = [Math.cos(Math.PI / 2 * fraction), Math.sin(Math.PI / 2 * fraction), fraction];
                const actual = evaluation.point(parameter);
                for (let axis = 0; axis < 3; axis++) expect(actual[axis]).toBeCloseTo(expected[axis], 5);
            }
        }
    });
    it('retains a full cylindrical pcurve as a closed clamped ring and bounds cyclic supports', () => {
        const model = parseNativeTopology(nativeFixture(cylindricalPcurveNodes()));
        const curve = model.curves.find(curve => curve.id === 40)!;
        const evaluation = evaluateNativeCurve(curve);
        expect(evaluation.point(0)).toEqual(evaluation.point(1));
        expect(isShellTopologicallyClosed(model, model.shells[0])).toBe(true);
        const cycle = planarPcurveNodes();
        const support = cycle.find(node => node.index === 110)!;
        support.kind = 67;
        support.values = { section: 210, sweep: [0, 0, 1] };
        expect(() => parseNativeTopology(nativeFixture(cycle))).toThrow('nesting exceeds');
    });
    it('rejects rather than misses a NURBS support ridge narrower than the minimum fit span', () => {
        const knots = [0, 0.123456, 0.123456001, 0.123456002, 1];
        expect(() => fitNativeSurfaceCurve(1, { id: 2, curveType: 'bspline', params: {
            degree: 1, knots: [0, 1], multiplicities: [2, 2],
            controlPoints: [{ x: 0, y: 0.5, z: 0 }, { x: 1, y: 0.5, z: 0 }],
        } }, { id: 3, surfaceType: 'bspline', params: {
            uDegree: 1, vDegree: 1, uKnots: knots, vKnots: [0, 1], uMultiplicities: [2, 1, 1, 1, 2], vMultiplicities: [2, 2],
            controlPoints: knots.map((x, index) => [{ x, y: 0, z: index === 2 ? 1 : 0 }, { x, y: 1, z: index === 2 ? 1 : 0 }]),
        } })).toThrow('fit tolerance');
    });
    it('evaluates cone, sphere, torus and rational NURBS pcurve supports without rescaling angular or spline parameters', () => {
        const frame = { origin: { x: 0, y: 0, z: 0 }, axis: { x: 0, y: 0, z: 1 }, refDirection: { x: 1, y: 0, z: 0 } };
        for (const surfaceType of ['cone', 'sphere', 'torus', 'bspline']) {
            const spline = surfaceType === 'bspline';
            const axial = surfaceType === 'cone';
            const last = spline ? [1, 0.5] : [Math.PI / 2, axial ? 0.001 : Math.PI / 4];
            const fitted = fitNativeSurfaceCurve(1, { id: 2, curveType: 'bspline', params: {
                degree: 1, knots: [7, 11], multiplicities: [2, 2],
                controlPoints: [{ x: 0, y: 0, z: 0 }, { x: last[0], y: last[1], z: 0 }],
            } }, { id: 3, surfaceType, params: spline ? {
                uDegree: 1, vDegree: 1, uKnots: [0, 1], vKnots: [0, 1], uMultiplicities: [2, 2], vMultiplicities: [2, 2],
                controlPoints: [[{ x: 0, y: 0, z: 0 }, { x: 0, y: 2, z: 0 }], [{ x: 2, y: 0, z: 0 }, { x: 2, y: 2, z: 0 }]],
                weights: [[1, 2], [2, 4]],
            } : { ...frame, radius: 2, halfAngle: Math.PI / 4, majorRadius: 3, minorRadius: 1 } });
            const evaluation = evaluateNativeCurve(fitted);
            expect(evaluation.domain).toEqual([7, 11]);
            for (let sample = 0; sample <= 32; sample++) {
                const fraction = sample / 32;
                const first = last[0] * fraction;
                const second = last[1] * fraction;
                const radius = axial ? 2 + fraction : surfaceType === 'sphere' ? 2 * Math.cos(second) : 3 + Math.cos(second);
                const expected = spline ? [4 * first / (1 + first), 4 * second / (1 + second), 0] :
                    [radius * Math.cos(first), radius * Math.sin(first), axial ? fraction : (surfaceType === 'sphere' ? 2 : 1) * Math.sin(second)];
                const actual = evaluation.point(7 + 4 * fraction);
                for (let axis = 0; axis < 3; axis++) expect(actual[axis]).toBeCloseTo(expected[axis], 5);
            }
        }
    });
    it('preserves a pcurve parameter corner instead of averaging its unequal one-sided derivatives', () => {
        const fitted = fitNativeSurfaceCurve(1, { id: 2, curveType: 'bspline', params: {
            degree: 1, knots: [0, 0.5, 1], multiplicities: [2, 1, 2],
            controlPoints: [{ x: 0, y: 0, z: 0 }, { x: Math.PI / 4, y: 0, z: 0 }, { x: Math.PI / 4, y: 0.001, z: 0 }],
        } }, { id: 3, surfaceType: 'cylinder', params: { origin: { x: 0, y: 0, z: 0 }, axis: { x: 0, y: 0, z: 1 },
            refDirection: { x: 1, y: 0, z: 0 }, radius: 1 } });
        const params = fitted.params as { knots: number[]; multiplicities: number[] };
        expect(params.multiplicities[params.knots.indexOf(0.5)]).toBe(3);
        const evaluation = evaluateNativeCurve(fitted);
        expect(evaluation.point(0.5)[2]).toBe(0);
        expect(evaluation.point(0.75)[2]).toBeCloseTo(0.5, 10);
        expect(evaluation.point(0.25)[0]).toBeCloseTo(Math.cos(Math.PI / 8), 5);
    });
    it('does not alias a many-turn cylindrical pcurve into a constant fitted curve', () => {
        expect(() => fitNativeSurfaceCurve(1, { id: 2, curveType: 'bspline', params: {
            degree: 1, knots: [0, 1], multiplicities: [2, 2],
            controlPoints: [{ x: 0, y: 0, z: 0 }, { x: 2000 * Math.PI, y: 0, z: 0 }],
        } }, { id: 3, surfaceType: 'cylinder', params: { origin: { x: 0, y: 0, z: 0 }, axis: { x: 0, y: 0, z: 1 },
            refDirection: { x: 1, y: 0, z: 0 }, radius: 1 } })).toThrow('fit tolerance');
        const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1], [1, 0]];
        expect(() => fitNativeSurfaceCurve(1, { id: 2, curveType: 'bspline', params: {
            degree: 1, knots: [0, 1], multiplicities: [2, 2],
            controlPoints: [{ x: 0, y: 0.5, z: 0 }, { x: 1000, y: 0.5, z: 0 }],
        } }, { id: 3, surfaceType: 'bspline', params: {
            uDegree: 2, vDegree: 1, uPeriodic: true, uKnots: [0, 0.25, 0.5, 0.75, 1], vKnots: [0, 1],
            uMultiplicities: [3, 2, 2, 2, 3], vMultiplicities: [2, 2],
            controlPoints: ring.map(([x, y]) => [{ x, y, z: 0 }, { x, y, z: 1 }]),
            weights: ring.map((_, index) => Array(2).fill(index % 2 ? Math.SQRT1_2 : 1)),
        } })).toThrow('fit tolerance');
    });
    it('preserves multiple native shells without guessing which bounds a cavity', () => {
        const nodes = tetrahedronNodes();
        nodes.find(node => node.index === 4)!.values.next = 2004;
        for (const original of tetrahedronNodes().filter(node => node.kind !== 101 && node.kind !== 12)) {
            const fields = nativeBaseSchemas[13006][original.kind];
            const pointers = new Set(fields.filter(field => field[1] === 'p').map(field => field[0]));
            const values = { ...original.values };
            for (const [name, value] of Object.entries(values)) if (pointers.has(name) && typeof value === 'number' && value > 1) {
                values[name] = value === 3 ? 3 : value + 2000;
            }
            nodes.push({ ...original, index: original.index + 2000, values });
        }
        const model = parseNativeTopology(nativeFixture(nodes));
        expect(model.bodies[0].shells).toEqual([4, 2004]);
        expect(model.shells).toHaveLength(2);
        const entities = new ParasolidToStepMapper().mapModel(model);
        expect(entities.filter(entity => entity.type === 'CLOSED_SHELL')).toHaveLength(2);
        expect(entities.filter(entity => entity.type === 'SHELL_BASED_SURFACE_MODEL')).toHaveLength(1);
        expect(entities.some(entity => entity.type === 'MANIFOLD_SOLID_BREP' || entity.type === 'BREP_WITH_VOIDS')).toBe(false);
    });
    it('validates trimmed-curve source parameters, metre-scaled lines and edge endpoints', () => {
        const nodes = trimmedTetrahedronNodes();
        const curve = parseNativeTopology(nativeFixture(nodes)).curves.find(curve => curve.id === 1200)!;
        expect(curve.params).toMatchObject({ nativeParameterRange: [0, 0.001], basisCurve: 210 });
        const wrapper = nodes.find(node => node.index === 1200)!;
        wrapper.values.parm_2 = 0.002;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('stored trim endpoint');
        wrapper.values.parm_2 = 0.0005;
        wrapper.values.point_2 = [0, 0.0005, 0];
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('edge vertices disagree');
        wrapper.values.basis_curve = 1200;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('nesting exceeds');
    });
    it('preserves verified signed offset surfaces and rejects unchecked reversed supports and cycles', () => {
        const nodes = tetrahedronNodes();
        nodes.find(node => node.index === 100)!.values.surface = 1100;
        const offset: TestNode = { kind: 60, index: 1100, values: { surface: 110, offset: -0.00025, check: 86, true_offset: 1, scale: -31415800000000 } };
        nodes.push(offset);
        const model = parseNativeTopology(nativeFixture(nodes));
        expect(model.surfaces.find(surface => surface.id === 1100)).toMatchObject({ surfaceType: 'offset', params: { basisSurface: 110, distance: -0.25 } });
        const entities = new ParasolidToStepMapper().mapModel(model);
        expect(entities.find(entity => entity.type === 'OFFSET_SURFACE')?.attrs).toMatch(/,-0\.250*,\.U\.$/);
        offset.values.check = 85;
        nodes.find(node => node.index === 110)!.values.sense = 45;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('offset status');
        offset.values.check = 86;
        offset.values.surface = 1100;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('nesting exceeds');
    });
    it('uses terminal fin vertices along forward cycles for polygonal boundaries', () => {
        const model = parseNativeTopology(nativeFixture(tetrahedronNodes()));
        expect(model.faces).toHaveLength(4);
        expect(model.loops).toHaveLength(4);
        expect(model.edges).toHaveLength(6);
        expect(model.vertices).toHaveLength(4);
        expect(model.edges.find(edge => edge.id === 200)).toMatchObject({ startVertex: 20, endVertex: 22, sense: true });
        expect(isShellTopologicallyClosed(model, model.shells[0])).toBe(true);
        for (const edge of model.edges) {
            const start = model.vertices.find(vertex => vertex.id === edge.startVertex)!.position;
            const end = model.vertices.find(vertex => vertex.id === edge.endVertex)!.position;
            const curve = model.curves.find(curve => curve.id === edge.curve)!.params as { start: typeof start; end: typeof end };
            const dot = (end.x - start.x) * (curve.end.x - curve.start.x) +
                (end.y - start.y) * (curve.end.y - curve.start.y) + (end.z - start.z) * (curve.end.z - curve.start.z);
            expect(dot > 0).toBe(edge.sense);
        }
    });

    it('keeps independently owned bodies and their trim identities separate', () => {
        const first = cylinderNodes();
        const second = cylinderNodes().filter(node => node.kind !== 101).map(node => {
            const values = { ...node.values };
            for (const [name, type] of nativeBaseSchemas[13006][node.kind]) {
                if (type === 'p' && typeof values[name] === 'number' && values[name] > 1) values[name] += 1000;
            }
            return { ...node, index: node.index + 1000, values };
        });
        first.find(node => node.kind === 12)!.values.next = 1003;
        second.find(node => node.kind === 12)!.values.owner = 2;
        const model = parseNativeTopology(nativeFixture([...first, ...second]));
        expect(model.bodies).toEqual([{ id: 3, shells: [4] }, { id: 1003, shells: [1004] }]);
        expect(model.shells).toHaveLength(2);
        expect(model.edges).toHaveLength(4);
        expect(model.shells.every(shell => isShellTopologicallyClosed(model, shell))).toBe(true);
    });

    it('preserves paired ring edges, boundary loops, analytic frames and millimetre units', () => {
        const model = parseNativeTopology(nativeFixture(cylinderNodes()));
        expect(model.bodies).toEqual([{ id: 3, shells: [4] }]);
        expect(model.faces).toHaveLength(3);
        expect(model.loops).toHaveLength(4);
        expect(model.edges).toHaveLength(2);
        expect(model.vertices).toHaveLength(2);
        expect(model.vertices[0]).toEqual({ id: -50, position: { x: 2, y: 0, z: 1 } });
        expect(model.edges.every(edge => edge.startVertex === edge.endVertex)).toBe(true);
        expect(isShellTopologicallyClosed(model, model.shells[0])).toBe(true);
        expect(model.shells[0].closed).toBe(true);
        expect(model.edges.map(edge => edge.sense)).toEqual([true, false]);
        const entities = new ParasolidToStepMapper().mapModel(model);
        expect(entities.filter(entity => entity.type === 'MANIFOLD_SOLID_BREP')).toHaveLength(1);
        expect(entities.filter(entity => entity.type === 'FACE_BOUND')).toHaveLength(4);
        expect(entities.some(entity => entity.type === 'FACE_OUTER_BOUND')).toBe(false);
    });

    it('combines face and surface senses without changing fin cycles', () => {
        const nodes = cylinderNodes();
        nodes.find(node => node.index === 10)!.values.sense = 45;
        nodes.find(node => node.index === 20)!.values.sense = 45;
        const model = parseNativeTopology(nativeFixture(nodes));
        expect(model.faces[0].sense).toBe(true);
        expect(model.loops[0].senses).toEqual([true]);
    });

    it('fails on broken ownership, paired uses and non-head cycles', () => {
        for (const [index, field, value] of [[10, 'shell', 1], [70, 'other', 1], [70, 'forward', 72], [70, 'backward', 72]] as const) {
            const nodes = cylinderNodes();
            nodes.find(node => node.index === index)!.values[field] = value;
            expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow(NativeReadError);
        }
    });

    it('reports unsupported native curves instead of inferring replacement boundaries', () => {
        const nodes = cylinderNodes();
        nodes.find(node => node.index === 40)!.kind = 54;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('curve type 54 is not supported yet');
    });

    it('ports ellipse carriers with ordered radii, native frames and shared ring anchors', () => {
        const nodes = cylinderNodes();
        const ellipse = nodes.find(node => node.index === 40)!;
        ellipse.kind = 32;
        Object.assign(ellipse.values, { major_radius: 0.003, minor_radius: 0.002, x_axis: [0, 1, 0] });
        const model = parseNativeTopology(nativeFixture(nodes));
        expect(model.curves.find(curve => curve.id === 40)).toMatchObject({ curveType: 'ellipse', params: {
            center: { x: 0, y: 0, z: 1 }, normal: { x: 0, y: 0, z: 1 },
            refDirection: { x: 0, y: 1, z: 0 }, majorRadius: 3, minorRadius: 2,
        } });
        expect(model.vertices.find(vertex => vertex.id === -50)!.position).toEqual({ x: 0, y: 3, z: 1 });
        expect(model.edges.find(edge => edge.id === 50)).toMatchObject({ startVertex: -50, endVertex: -50 });
        const entity = new ParasolidToStepMapper().mapModel(model).find(entity => entity.type === 'ELLIPSE');
        expect(entity?.attrs).toMatch(/,3\.0,2\.0$/);
    });

    it('rejects ellipse source radii without reordering or replacing the carrier', () => {
        for (const [major, minor] of [[0.001, 0.002], [0, 0], [0.002, -0.001], [Infinity, 0.001], [Number.MAX_VALUE, 0.001]]) {
            const nodes = cylinderNodes();
            const ellipse = nodes.find(node => node.index === 40)!;
            ellipse.kind = 32;
            Object.assign(ellipse.values, { major_radius: major, minor_radius: minor });
            expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow(NativeReadError);
        }
    });

    it('ports intersection charts with exact limit points and native chord-length parameters', () => {
        const model = parseNativeTopology(nativeFixture(intersectionNodes()));
        const curve = model.curves.find(curve => curve.curveType === 'bspline')!;
        expect(curve.params).toMatchObject({ degree: 1, controlPoints: [
            { x: 0, y: 0, z: 0 }, { x: 0.5, y: 0, z: 0 }, { x: 1, y: 0, z: 0 },
        ], multiplicities: [2, 1, 2], source: 'native-intersection-chart', fitToleranceMm: 0.01 });
        const params = curve.params as { knots: number[] };
        expect(params.knots[0]).toBe(2);
        expect(params.knots[1]).toBeCloseTo(2.006, 12);
        expect(params.knots[2]).toBeCloseTo(2.012, 12);
        expect(new ParasolidToStepMapper().mapModel(model).filter(entity => entity.type === 'B_SPLINE_CURVE_WITH_KNOTS')).toHaveLength(1);
    });

    it('ports polynomial and homogeneous rational NURBS with source knots and zero-padded multiplicities', () => {
        for (const rational of [false, true]) {
            const model = parseNativeTopology(nativeFixture(nurbsNodes(rational)));
            const curve = model.curves.find(curve => curve.curveType === 'bspline')!;
            const params = curve.params;
            const edge = model.edges.find(edge => edge.curve === curve.id)!;
            const start = model.vertices.find(vertex => vertex.id === edge.startVertex)!.position;
            const end = model.vertices.find(vertex => vertex.id === edge.endVertex)!.position;
            expect(params).toMatchObject({ degree: 2, controlPoints: [
                start, { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2, z: (start.z + end.z) / 2 }, end,
            ], knots: [0, 1], multiplicities: [3, 3], source: 'native-nurbs' });
            const entities = new ParasolidToStepMapper().mapModel(model);
            if (rational) {
                expect(params).toMatchObject({ weights: [1, 2, 1] });
                const entity = entities.find(entity => entity.components?.some(component => component.type === 'RATIONAL_B_SPLINE_CURVE'))!;
                expect(entity.components).toContainEqual({ type: 'RATIONAL_B_SPLINE_CURVE', attrs: '(1.0,2.0,1.0)' });
                expect(ParasolidToStepMapper.toStepFile(entities)).toContain('RATIONAL_B_SPLINE_CURVE((1.0,2.0,1.0))');
            } else {
                expect(entities.filter(entity => entity.type === 'B_SPLINE_CURVE_WITH_KNOTS')).toHaveLength(1);
            }
        }
    });

    it('rejects inconsistent NURBS arrays and nonpositive or nonfinite homogeneous weights', () => {
        for (const weight of [0, -1, Infinity, NaN]) {
            const nodes = nurbsNodes(true);
            (nodes.find(node => node.index === 1101)!.values.vertices as number[])[7] = weight;
            expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('NURBS weight');
        }
        for (const values of [[2, 3, 0], [3, 3, 1], [0, 6, 0]]) {
            const nodes = nurbsNodes();
            nodes.find(node => node.index === 1102)!.values.mult = values;
            expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('NURBS knot or control counts');
        }
    });

    it('ports tensor-product NURBS surfaces in U-major order with rational weights', () => {
        for (const rational of [false, true]) {
            const model = parseNativeTopology(nativeFixture(nurbsSurfaceNodes(rational)));
            const surface = model.surfaces.find(surface => surface.surfaceType === 'bspline')!;
            expect(surface.params).toMatchObject({ uDegree: 1, vDegree: 1, uKnots: [0, 1], vKnots: [0, 1],
                uMultiplicities: [2, 2], vMultiplicities: [2, 2], source: 'native-nurbs' });
            const params = surface.params as { controlPoints: unknown[][]; weights?: number[][] };
            expect(params.controlPoints.map(row => row.length)).toEqual([2, 2]);
            const entities = new ParasolidToStepMapper().mapModel(model);
            if (rational) {
                expect(params.weights).toEqual([[1, 2], [2, 4]]);
                expect(entities.some(entity => entity.components?.some(component => component.type === 'RATIONAL_B_SPLINE_SURFACE'))).toBe(true);
            } else {
                expect(entities.filter(entity => entity.type === 'B_SPLINE_SURFACE_WITH_KNOTS')).toHaveLength(1);
            }
        }
    });

    it('rejects NURBS surfaces with inconsistent tensor dimensions or weights', () => {
        const nodes = nurbsSurfaceNodes();
        nodes.find(node => node.index === 1200)!.values.n_v_vertices = 3;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('NURBS knot or control counts');
        const model = parseNativeTopology(nativeFixture(nurbsSurfaceNodes(true)));
        const params = model.surfaces.find(surface => surface.surfaceType === 'bspline')!.params as { weights: number[][] };
        params.weights[0][1] = -1;
        expect(() => new ParasolidToStepMapper().mapModel(model)).toThrow('valid B-spline surface data');
    });

    it('reverses intersection controls and parameters together for a negative chart scale', () => {
        const model = parseNativeTopology(nativeFixture(intersectionNodes(-10)));
        const params = model.curves.find(curve => curve.curveType === 'bspline')!.params as { controlPoints: Array<{ x: number }>; knots: number[] };
        expect(params.controlPoints.map(point => point.x)).toEqual([1, 0.5, 0]);
        expect(params.knots[0]).toBeCloseTo(1.988, 12);
        expect(params.knots[2]).toBe(2);
    });

    it('shares a stored endpoint for a closed clamped chart ring without forcing open charts closed', () => {
        const nodes = closedChartNodes();
        const model = parseNativeTopology(nativeFixture(nodes));
        expect(model.vertices.find(vertex => vertex.id === -50)!.position).toEqual({ x: 2, y: 0, z: 1 });
        expect(model.edges.find(edge => edge.id === 50)).toMatchObject({ startVertex: -50, endVertex: -50 });
        expect(isShellTopologicallyClosed(model, model.shells[0])).toBe(true);
        nodes.find(node => node.index === 1003)!.values.hvec = [0.0021, 0, 0.001];
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('open spline trim');
    });

    it('refines stored intersection rings onto their analytic supports without changing parameter bounds', () => {
        const model = parseNativeTopology(nativeFixture(closedChartNodes()));
        const curve = model.curves.find(curve => curve.id === 40)!;
        expect(curve.params).toMatchObject({ degree: 3, source: 'refined-native-intersection-chart', storedChordalErrorMm: 1 });
        const evaluator = evaluateNativeCurve(curve);
        for (let index = 0; index <= 64; index++) {
            const domain = evaluator.domain!;
            const point = evaluator.point(domain[0] + (domain[1] - domain[0]) * index / 64);
            expect(Math.abs(Math.hypot(point[0], point[1]) - 2)).toBeLessThan(2e-5);
            expect(point[2]).toBeCloseTo(1, 10);
        }
    });

    it('rejects unusable intersection charts instead of inventing a substitute curve', () => {
        for (const [field, value] of [['chart_count', 4], ['base_scale', 0], ['chordal_error', -0.01],
            ['parameter_error', [0, 0]], ['hvec', [0, 0, 0, 0, 0, 0, 0, 0, 0]]] as Array<[string, number | number[]]>) {
            const nodes = intersectionNodes();
            nodes.find(node => node.index === 1001)!.values[field] = value;
            expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow(NativeReadError);
        }
        const nodes = intersectionNodes();
        nodes.find(node => node.index === 1002)!.values.type = 63;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('intersection limit type');
    });

    it('rejects zero-radius circles, missing geometry owners and trailing sections', () => {
        const nodes = cylinderNodes();
        nodes.find(node => node.index === 40)!.values.radius = 0;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('non-positive or non-finite radius');
        const transformed = cylinderNodes();
        transformed.find(node => node.index === 40)!.values.geometric_owner = 200;
        expect(() => parseNativeTopology(nativeFixture(transformed))).toThrow('unresolved geometric_owner chain');
        expect(() => parseNativeTopology(Buffer.concat([nativeFixture(cylinderNodes()), word(1)]))).toThrow('trailing sections');
    });

    it('rejects a native frame that would move the circle trim anchor during STEP normalization', () => {
        const nodes = cylinderNodes();
        nodes.find(node => node.index === 40)!.values.x_axis = [0, 0, 1];
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('non-orthogonal native parameter frame');
    });

    it('rejects an edge fin without an edge rather than guessing a vertex loop', () => {
        const nodes = cylinderNodes();
        nodes.find(node => node.index === 70)!.values.edge = 1;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('edge fin has no edge');
    });

    it('ports native vertex-only cone apex trims without inventing a degenerate edge', () => {
        const model = parseNativeTopology(nativeFixture(coneNodes()));
        expect(model.faces).toHaveLength(2);
        expect(model.edges).toHaveLength(1);
        expect(model.loops.find(loop => loop.id === 32)).toEqual({ id: 32, vertex: 101, edges: [], senses: [] });
        expect(isShellTopologicallyClosed(model, model.shells[0])).toBe(true);
        const entities = new ParasolidToStepMapper().mapModel(model);
        expect(entities.filter(entity => entity.type === 'VERTEX_LOOP')).toHaveLength(1);
        expect(entities.find(entity => entity.type === 'CONICAL_SURFACE')!.attrs).toContain(',0.0,');
        expect(entities.filter(entity => entity.type === 'MANIFOLD_SOLID_BREP')).toHaveLength(1);
        model.loops.find(loop => loop.id === 32)!.vertex = 999;
        expect(isShellTopologicallyClosed(model, model.shells[0])).toBe(false);
    });

    it('refuses malformed query-sense fins and mixed vertex/edge boundaries', () => {
        for (const [field, value] of [['other', 70], ['edge', 50], ['backward', 70], ['vertex', 1]] as const) {
            const nodes = coneNodes();
            nodes.find(node => node.index === 72)!.values[field] = value;
            expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow(NativeReadError);
        }
        const model = parseNativeTopology(nativeFixture(coneNodes()));
        model.loops.find(loop => loop.id === 32)!.edges.push(50);
        model.loops.find(loop => loop.id === 32)!.senses.push(true);
        expect(isShellTopologicallyClosed(model, model.shells[0])).toBe(false);
        expect(() => new ParasolidToStepMapper().mapModel(model)).toThrow('vertex loop');
    });

    it('does not silently select inference for an unknown runtime topology option', () => {
        expect(() => convertSldprtToStep(Buffer.alloc(0), 'test.stp', { topology: 'typo' as 'native' })).toThrow('topology must be native or inferred');
    });

    it('preserves circular shared-geometry ownership without mistaking it for a transform', () => {
        const nodes = cylinderNodes();
        nodes.find(node => node.index === 22)!.values.geometric_owner = 100;
        nodes.push({ kind: 141, index: 100, values: { owner: 12, next: 100, previous: 100, shared_geometry: 22 } });
        expect(parseNativeTopology(nativeFixture(nodes)).surfaces).toHaveLength(3);
        nodes.find(node => node.index === 100)!.values.shared_geometry = 40;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('shared geometry ownership disagrees');
    });
});

describe('independent native STEP geometry', () => {
    const cli = process.env.SOLIDCRAFT_CLI;
    const kernelTest = cli ? it : it.skip;
    const measure = (nodes: TestNode[], directory: string, name: string) => {
        const model = parseNativeTopology(nativeFixture(nodes));
        const file = join(directory, `${name}.step`);
        writeFileSync(file, ParasolidToStepMapper.toStepFile(new ParasolidToStepMapper().mapModel(model)));
        return JSON.parse(execFileSync(cli!, ['eval', file], { encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }));
    };

    kernelTest('imports cone apex and elliptical-cylinder trims with their analytic measurements', () => {
        const directory = mkdtempSync(join(tmpdir(), 'open-sld-analytic-'));
        try {
            const cone = measure(coneNodes(), directory, 'cone');
            expect(compareMeasurements(measure(coneNodes(true), directory, 'signed-cone'), cone)).toEqual([]);
            expect(compareMeasurements(cone, { body_count: 1, bodies: [{ closed: true, faces: 2,
                area_mm2: 4 * Math.PI + 2 * Math.PI * Math.sqrt(5), volume_mm3: 4 * Math.PI / 3,
                bbox: { min: [-2, -2, 0], max: [2, 2, 1] } }] })).toEqual([]);
            const ellipse = measure(ellipticalCylinderNodes(), directory, 'ellipse');
            expect(compareMeasurements(ellipse, { body_count: 1, bodies: [{ closed: true, faces: 3,
                area_mm2: 20 * Math.PI + 4 * Math.SQRT2 * Math.PI, volume_mm3: 16 * Math.PI,
                bbox: { min: [-2, -2, 0], max: [2, 2, 6] } }] })).toEqual([]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 60_000);

    kernelTest('imports polynomial and rational NURBS curves and surfaces without changing the tetrahedron', () => {
        const directory = mkdtempSync(join(tmpdir(), 'open-sld-nurbs-'));
        try {
            const baseline = measure(tetrahedronNodes(), directory, 'baseline');
            expect(compareMeasurements(measure(trimmedTetrahedronNodes(), directory, 'trimmed'), baseline)).toEqual([]);
            for (const rational of [false, true]) {
                expect(compareMeasurements(measure(nurbsNodes(rational), directory, `curve-${rational}`), baseline)).toEqual([]);
                expect(compareMeasurements(measure(planarPcurveNodes(rational), directory, `pcurve-${rational}`), baseline)).toEqual([]);
                expect(compareMeasurements(measure(nurbsSurfaceNodes(rational), directory, `surface-${rational}`), baseline)).toEqual([]);
            }
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 60_000);

    kernelTest('imports a reconstructed native blend as the exact quarter-cylinder solid', () => {
        const directory = mkdtempSync(join(tmpdir(), 'open-sld-blend-'));
        try {
            const actual = measure(quarterBlendNodes(), directory, 'quarter-blend');
            expect(compareMeasurements(measure(chartlessQuarterNodes(), directory, 'traced-quarter'), actual)).toEqual([]);
            expect(compareMeasurements(actual, { body_count: 1, bodies: [{ closed: true, faces: 5,
                area_mm2: 4 + 1.5 * Math.PI, volume_mm3: Math.PI / 2,
                bbox: { min: [0, 0, 0], max: [1, 1, 2] } }] })).toEqual([]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 60_000);

    kernelTest('imports a nonplanar pcurve without changing its cylindrical solid', () => {
        const directory = mkdtempSync(join(tmpdir(), 'open-sld-surface-curve-'));
        try {
            expect(compareMeasurements(measure(cylindricalPcurveNodes(), directory, 'pcurve'), measure(cylinderNodes(), directory, 'baseline'))).toEqual([]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 60_000);

    kernelTest('imports signed native plane offsets without changing the solid measurements', () => {
        const directory = mkdtempSync(join(tmpdir(), 'open-sld-offset-'));
        try {
            const nodes = tetrahedronNodes();
            const originals = nodes.filter(node => node.kind === 50);
            for (const plane of originals) {
                const point = plane.values.pvec as number[];
                const normal = plane.values.normal as number[];
                const support = { ...plane, index: plane.index + 1000, values: { ...plane.values,
                    pvec: point.map((value, index) => value - normal[index] * 0.00025) } };
                nodes.push(support);
                plane.kind = 60;
                plane.values = { surface: support.index, offset: 0.00025, check: 86, true_offset: 1, scale: -31415800000000 };
            }
            expect(compareMeasurements(measure(nodes, directory, 'offset'), measure(tetrahedronNodes(), directory, 'baseline'))).toEqual([]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 60_000);
});

describe('native swept construction geometry', () => {
    const kernelTest = process.env.SOLIDCRAFT_CLI ? it : it.skip;
    kernelTest('imports exact native linear-extrusion and revolution carriers', () => {
        const directory = mkdtempSync(join(tmpdir(), 'open-sld-sweep-'));
        try {
            const measure = (nodes: TestNode[], name: string) => {
                const model = parseNativeTopology(nativeFixture(nodes));
                const path = join(directory, `${name}.step`);
                writeFileSync(path, ParasolidToStepMapper.toStepFile(new ParasolidToStepMapper().mapModel(model)));
                return JSON.parse(execFileSync(process.env.SOLIDCRAFT_CLI!, ['eval', path], { encoding: 'utf8' }));
            };
            const baseline = measure(cylinderNodes(), 'baseline');
            for (const kind of [67, 68]) {
                const nodes = cylinderNodes();
                const surface = nodes.find(node => node.index === 22)!;
                surface.kind = kind;
                if (kind === 67) surface.values = { section: 40, sweep: [0, 0, 1] };
                else {
                    nodes.push({ kind: 30, index: 2200, values: { pvec: [0.002, 0, 0.003], direction: [0, 0, -1] } });
                    surface.values = { profile: 2200, base: [0, 0, 0], axis: [0, 0, 1],
                        start: [-31415800000000, -31415800000000, -31415800000000],
                        end: [-31415800000000, -31415800000000, -31415800000000],
                        start_param: -31415800000000, end_param: -31415800000000 };
                }
                expect(compareMeasurements(measure(nodes, `sweep-${kind}`), baseline)).toEqual([]);
            }
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 60_000);
});

describe('native rolling-ball constructions', () => {
    it('refines a chart on a rational support and preserves its nonuniform source parameter domain', () => {
        const supports: [import('../src/step/ParasolidToStepMapper.js').PsSurface, import('../src/step/ParasolidToStepMapper.js').PsSurface] = [
            { id: 1, surfaceType: 'plane', params: { origin: { x: 0, y: 0, z: 1 }, normal: { x: 0, y: 0, z: 1 }, refDirection: { x: 1, y: 0, z: 0 } } },
            { id: 2, surfaceType: 'bspline', params: {
                uDegree: 2, vDegree: 1, uKnots: [0, 1], vKnots: [0, 1], uMultiplicities: [3, 3], vMultiplicities: [2, 2],
                controlPoints: [[1, 0], [1, 1], [0, 1]].map(([x, y]) => [{ x, y, z: 0 }, { x, y, z: 2 }]),
                weights: [[1, 1], [Math.SQRT1_2, Math.SQRT1_2], [1, 1]],
            } },
        ];
        const refined = refineNativeChart({ id: 3, curveType: 'bspline', params: {
            degree: 1, controlPoints: [{ x: 1, y: 0, z: 1 }, { x: Math.SQRT1_2, y: Math.SQRT1_2, z: 1 }, { x: 0, y: 1, z: 1 }],
            knots: [7, 9, 12], multiplicities: [2, 1, 2], fitToleranceMm: 0.1,
        } }, supports);
        expect(refined).toBeDefined();
        const evaluator = evaluateNativeCurve(refined!);
        expect(evaluator.domain).toEqual([7, 12]);
        for (let index = 0; index <= 64; index++) {
            const point = evaluator.point(7 + 5 * index / 64);
            expect(Math.abs(Math.hypot(point[0], point[1]) - 1)).toBeLessThan(2e-5);
            expect(point[2]).toBeCloseTo(1, 10);
        }
    });
    it('reconstructs a native procedural face with shared analytic boundary trims', () => {
        const model = parseNativeTopology(nativeFixture(quarterBlendNodes()));
        expect(model.faces).toHaveLength(5);
        expect(model.edges).toHaveLength(9);
        expect(isShellTopologicallyClosed(model, model.shells[0])).toBe(true);
        expect(model.surfaces.find(surface => surface.surfaceType === 'bspline')!.params).toMatchObject({ source: 'native-rolling-ball-fit', sourceCarrierId: 1604 });
        expect(new ParasolidToStepMapper().mapModel(model).filter(entity => entity.type === 'MANIFOLD_SOLID_BREP')).toHaveLength(1);
    });
    it('ports adaptive rolling-ball sections as a rational quarter-round surface', () => {
        const supports = [
            { id: 1, surfaceType: 'plane', params: { origin: { x: 0, y: 0, z: 0 }, normal: { x: 1, y: 0, z: 0 }, refDirection: { x: 0, y: 1, z: 0 } } },
            { id: 2, surfaceType: 'plane', params: { origin: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 }, refDirection: { x: 1, y: 0, z: 0 } } },
        ] as [import('../src/step/ParasolidToStepMapper.js').PsSurface, import('../src/step/ParasolidToStepMapper.js').PsSurface];
        const inputs = { spine: { id: 3, curveType: 'line', params: { start: { x: 1, y: 1, z: 0 }, end: { x: 1, y: 1, z: 1 } } },
            supports, radius: 1, tolerance: 1e-6, boundary: [[1, 0, 0], [0, 1, 0], [1, 0, 2], [0, 1, 2]] as [number, number, number][],
            vertices: [[1, 0, 0], [0, 1, 0], [1, 0, 2], [0, 1, 2]] as [number, number, number][] };
        const result = fitNativeBlend(inputs);
        expect(result.fitToleranceMm).toBeLessThan(1e-6);
        const target = 1 - Math.SQRT1_2;
        const foot = projectNativeSurface(result.surface)([target, target, 1]);
        expect(foot.point[0]).toBeCloseTo(target, 7);
        expect(foot.point[1]).toBeCloseTo(target, 7);
        expect(foot.point[2]).toBeCloseTo(1, 7);
        const firstTrack = result.trackPoint(0, [0.2, 0.1, 1]);
        const secondTrack = result.trackPoint(1, [0.1, 0.2, 1]);
        expect(firstTrack.point[0]).toBeCloseTo(0, 7);
        expect(firstTrack.point[1]).toBeCloseTo(1, 7);
        expect(secondTrack.point[0]).toBeCloseTo(1, 7);
        expect(secondTrack.point[1]).toBeCloseTo(0, 7);
        expect(Math.abs(firstTrack.tangent[2])).toBeCloseTo(1, 7);
        inputs.spine.params.start.x = inputs.spine.params.end.x = 10;
        inputs.spine.params.start.y = inputs.spine.params.end.y = 10;
        expect(() => fitNativeBlend(inputs)).toThrow('rolling-ball sections');
        const fallback = fitNativeBlend(inputs, { offsetPlaneFallback: true });
        expect(fallback.surface.params).toMatchObject({ centerSolver: 'offset-planes' });
        expect(projectNativeSurface(fallback.surface)([target, target, 1]).point[0]).toBeCloseTo(target, 7);
    });
    it('evaluates native rational controls without changing source knot domains', () => {
        const model = parseNativeTopology(nativeFixture(nurbsNodes(true)));
        const curve = model.curves.find(curve => curve.curveType === 'bspline')!;
        const params = curve.params as { controlPoints: Array<{ x: number; y: number; z: number }> };
        const evaluator = evaluateNativeCurve(curve);
        expect(evaluator.domain).toEqual([0, 1]);
        expect(evaluator.point(0)).toEqual(Object.values(params.controlPoints[0]));
        expect(evaluator.point(1)).toEqual(Object.values(params.controlPoints[2]));
        expect(evaluator.point(0.5)).toEqual(Object.values(params.controlPoints[1]));
        expect(evaluator.point(1 + Number.EPSILON)).toEqual(evaluator.point(1));
        expect(() => evaluator.point(1.001)).toThrow('Spline parameter');
    });

    it('projects analytic supports to their actual closest contacts', () => {
        const model = parseNativeTopology(nativeFixture(cylinderNodes()));
        expect(projectNativeSurface(model.surfaces.find(surface => surface.id === 20)!)([1, 2, 4]).point).toEqual([1, 2, 1]);
        const foot = projectNativeSurface(model.surfaces.find(surface => surface.id === 22)!)([3, 0, 4]);
        expect(foot.point).toEqual([2, 0, 4]);
        expect(foot.normal).toEqual([1, 0, 0]);
    });

    it('ports seeded rational surface inversion with bounded least-squares steps', () => {
        const projection = projectNativeSurface({ id: 1, surfaceType: 'bspline', params: {
            uDegree: 1, vDegree: 1, uKnots: [0, 1], vKnots: [0, 1], uMultiplicities: [2, 2], vMultiplicities: [2, 2],
            controlPoints: [[{ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }], [{ x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }]],
            weights: [[1, 2], [2, 4]],
        } });
        for (const seed of [undefined, [0.9, 0.1] as [number, number]]) {
            const foot = projection([0.25, 0.75, 2], seed);
            expect(foot.point[0]).toBeCloseTo(0.25, 7);
            expect(foot.point[1]).toBeCloseTo(0.75, 7);
            expect(foot.point[2]).toBe(0);
            expect(foot.normal[2]).toBeCloseTo(1, 12);
        }
    });
    it('solves along an active boundary on a skewed surface instead of clamping a coupled Newton step', () => {
        const projection = projectNativeSurface({ id: 1, surfaceType: 'bspline', params: {
            uDegree: 1, vDegree: 1, uKnots: [0, 1], vKnots: [0, 1], uMultiplicities: [2, 2], vMultiplicities: [2, 2],
            controlPoints: [[{ x: 0, y: 0, z: 0 }, { x: 10, y: 1, z: 0 }], [{ x: 1, y: 0, z: 0 }, { x: 11, y: 1, z: 0 }]],
        } });
        for (const [target, expected] of [
            [[0.53, -1, 0.2], [0.53, 0, 0]], [[10.53, 2, 0.2], [10.53, 1, 0]],
            [[4.3, 10.53, 0.2], [5.3, 0.53, 0]], [[6.7, -9.53, 0.2], [5.7, 0.47, 0]],
        ]) {
            const foot = projection(target as [number, number, number]);
            for (let axis = 0; axis < 3; axis++) expect(foot.point[axis]).toBeCloseTo(expected[axis], 10);
        }
    });
    it('does not accept an opposite-side stationary maximum as the nearest rational surface foot', () => {
        const ring = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1], [1, 0]];
        const surface = { id: 1, surfaceType: 'bspline', params: {
            uDegree: 2, vDegree: 1, uKnots: [0, 0.25, 0.5, 0.75, 1], vKnots: [0, 1],
            uMultiplicities: [3, 2, 2, 2, 3], vMultiplicities: [2, 2],
            controlPoints: ring.map(([x, y]) => [{ x, y, z: 0 }, { x, y, z: 2 }]),
            weights: ring.map((_, index) => Array(2).fill(index % 2 ? Math.SQRT1_2 : 1)),
        } };
        const projection = projectNativeSurface(surface);
        const foot = projection([2, 0, 1], [0.5, 0.5]);
        expect(foot.point).toEqual([1, 0, 1]);
        expect(foot.normal).toEqual([1, 0, 0]);
        const oblique = projection([1, Math.sqrt(3), 1]);
        expect(oblique.point[0]).toBeCloseTo(0.5, 7);
        expect(oblique.point[1]).toBeCloseTo(Math.sqrt(3) / 2, 7);
        expect(oblique.normal[0]).toBeCloseTo(0.5, 7);
        expect(oblique.normal[1]).toBeCloseTo(Math.sqrt(3) / 2, 7);
        expect(oblique.normal[2]).toBeCloseTo(0, 10);
        const periodic = projectNativeSurface({ ...surface, params: { ...surface.params, uPeriodic: true } });
        const angle = -0.05;
        const seamFoot = periodic([2 * Math.cos(angle), 2 * Math.sin(angle), 1], [0, 0.5]);
        expect(seamFoot.point[0]).toBeCloseTo(Math.cos(angle), 8);
        expect(seamFoot.point[1]).toBeCloseTo(Math.sin(angle), 8);
        expect(seamFoot.point[2]).toBeCloseTo(1, 10);
    });
    const blend = (values: TestNode['values']) => {
        const nodes = cylinderNodes();
        const node = nodes.find(node => node.index === 22)!;
        node.kind = 56;
        Object.assign(node.values, { blend_type: 82, surface: [20, 21], spine: 40, range: [0.002, 0.002], thumb_weight: [1, 1] }, values);
        return readNativeRecords(nativeFixture(nodes)).nodes.get(22)!;
    };

    it('ports signed radii, selector and support-normal reversal without losing source order', () => {
        expect(readNativeBlend(blend({}))).toMatchObject({ kind: 'rolling-ball', supports: [20, 21], spine: 40, signedRadius: 2, reversed: [false, false] });
        expect(readNativeBlend(blend({ blend_type: 69, range: [-0.002, 0.002] }))).toMatchObject({ firstIsPair: true, signedRadius: -2, reversed: [false, true] });
        expect(readNativeBlend(blend({ range: [0, 0] }))).toMatchObject({ kind: 'support-pair' });
    });

    it('rejects inconsistent offsets, selectors, references and non-unit support weights', () => {
        const cases: TestNode['values'][] = [{ range: [0.001, 0.002] }, { thumb_weight: [0, 1] }, { blend_type: 0 },
            { surface: [1, 21] }, { range: [Infinity, Infinity] }, { blend_type: 69, range: [0, 0] }];
        for (const values of cases) {
            expect(() => readNativeBlend(blend(values))).toThrow(NativeReadError);
        }
    });
});

describe('external NIST native topology', () => {
    const root = process.env.NIST_SAMPLES_DIR;
    const ctc02 = join(root ?? '', 'SolidWorks MBD 2018', 'nist_ctc_02_asme1_rc_sw1802.SLDPRT');
    const ctc02Reference = join(root ?? '', 'CTC Definitions', 'nist_ctc_02_asme1_rc.stp');
    const solidTest = root && process.env.SOLIDCRAFT_CLI && existsSync(ctc02) && existsSync(ctc02Reference) ? it : it.skip;
    solidTest('keeps every CTC_02 native face through kernel import and closes the reconstructed solid', () => {
        const directory = mkdtempSync(join(tmpdir(), 'open-sld-ctc02-'));
        try {
            const converted = convertSldprtToStep(readFileSync(ctc02), 'ctc02.step', { topology: 'native' })!;
            const output = join(directory, 'ctc02.step');
            writeFileSync(output, converted.step);
            const measure = (file: string) => JSON.parse(execFileSync(process.env.SOLIDCRAFT_CLI!, ['eval', file],
                { encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }));
            const actual = measure(output);
            const reference = measure(ctc02Reference);
            expect(actual.bodies).toHaveLength(1);
            const body = actual.bodies[0];
            const expected = reference.bodies.find((candidate: { closed: boolean }) => candidate.closed);
            expect(expected).toBeDefined();
            expect(body.closed).toBe(true);
            expect(body.kernel.faces).toBe(converted.model.faces.length);
            expect(converted.model.curves.filter(curve => (curve.params as { source?: string }).source === 'native-closed-blend-contact-track').length).toBeGreaterThanOrEqual(2);
            expect(Math.abs(body.volume_mm3 - expected.volume_mm3)).toBeLessThan(expected.volume_mm3 * 1e-4);
            expect(Math.abs(body.area_mm2 - expected.area_mm2)).toBeLessThan(expected.area_mm2 * 1e-3);
            for (const bound of ['min', 'max']) for (let axis = 0; axis < 3; axis++) {
                expect(Math.abs(body.bbox[bound][axis] - expected.bbox[bound][axis])).toBeLessThan(0.01);
            }
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 60_000);
    for (const name of ['nist_ftc_06_asme1_rd_sw1802.SLDPRT', 'nist_ftc_07_asme1_rd_sw1802.SLDPRT', 'nist_ftc_08_asme1_rc_sw1802.SLDPRT', 'nist_ftc_09_asme1_rd_sw1802.SLDPRT', 'nist_ftc_11_asme1_rb_sw1802.SLDPRT']) {
        const root = process.env.NIST_SAMPLES_DIR;
        const file = join(root ?? '', 'SolidWorks MBD 2018', name);
        const externalTest = root && existsSync(file) ? it : it.skip;
        externalTest(`preserves closed native trims for ${name}`, () => {
            const result = convertSldprtToStep(readFileSync(file), name, { topology: 'native' });
            expect(result).not.toBeNull();
            expect(result!.model.faces.length).toBeGreaterThan(0);
            expect(result!.model.shells.every(shell => shell.closed && isShellTopologicallyClosed(result!.model, shell))).toBe(true);
            expect(result!.entities.filter(entity => entity.type === 'MANIFOLD_SOLID_BREP')).toHaveLength(result!.model.bodies.length);
        });
    }
});