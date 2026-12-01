/// <reference types="jest" />
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NativeCursor, NativeReadError, readNativeRecords } from '../src/parser/ParasolidNativeReader.js';
import { nativeBaseSchemas } from '../src/parser/ParasolidNativeSchema.js';
import { parseNativeTopology } from '../src/parser/ParasolidNativeTopology.js';
import { ParasolidToStepMapper } from '../src/step/ParasolidToStepMapper.js';
import { isShellTopologicallyClosed } from '../src/step/validateTopology.js';
import { convertSldprtToStep } from '../src/step/convertSldprtToStep.js';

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

function nativeFixture(nodes: TestNode[]): Buffer {
    return stream(nodes.map(node => Buffer.concat([
        word(node.kind), word(node.index), ...nativeBaseSchemas[13006][node.kind].map(([name, type, , extent]) => {
            if (extent !== 0) throw new Error('This fixture encoder only handles scalar fields.');
            const value = node.values[name] ?? (type === 'p' ? 1 : type === 'c' ? 43 : 0);
            switch (type) {
                case 'p': case 'n': case 'w': return word(value as number);
                case 'd': return integer(value as number);
                case 'f': return real(value as number);
                case 'c': case 'u': case 'l': return Buffer.from([value as number]);
                case 'v': return Buffer.concat((Array.isArray(value) ? value : [0, 0, 0]).map(real));
                default: throw new Error(`Unsupported fixture field ${type}`);
            }
        }),
    ])));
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

describe('native ownership and circular trims', () => {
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
        nodes.find(node => node.index === 40)!.kind = 32;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('curve type 32 is not supported yet');
    });

    it('rejects zero-radius circles, missing geometry owners and trailing sections', () => {
        const nodes = cylinderNodes();
        nodes.find(node => node.index === 40)!.values.radius = 0;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('non-positive radius');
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

    it('reports vertex-only loops as a named unsupported case', () => {
        const nodes = cylinderNodes();
        nodes.find(node => node.index === 70)!.values.edge = 1;
        expect(() => parseNativeTopology(nativeFixture(nodes))).toThrow('vertex-only trim loops are not supported yet');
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

describe('external NIST native topology', () => {
    for (const name of ['nist_ftc_08_asme1_rc_sw1802.SLDPRT', 'nist_ftc_09_asme1_rd_sw1802.SLDPRT', 'nist_ftc_11_asme1_rb_sw1802.SLDPRT']) {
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