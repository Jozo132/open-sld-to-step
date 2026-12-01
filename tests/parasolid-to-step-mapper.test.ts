/// <reference types="jest" />

/**
 * parasolid-to-step-mapper.test.ts
 *
 * Unit tests for the ParasolidToStepMapper stub.
 */

import {
    ParasolidToStepMapper,
    PsModel,
} from '../src/step/ParasolidToStepMapper.js';
import { isShellTopologicallyClosed } from '../src/step/validateTopology.js';

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Construct a minimal empty PsModel (no bodies/faces/etc.). */
function emptyModel(): PsModel {
    return {
        bodies: [],
        shells: [],
        faces: [],
        loops: [],
        edges: [],
        vertices: [],
        curves: [],
        surfaces: [],
    };
}

/** Construct a minimal PsModel with one vertex and one body (no faces). */
function singleVertexModel(): PsModel {
    return {
        bodies: [{ id: 1, shells: [] }],
        shells: [],
        faces: [],
        loops: [],
        edges: [],
        vertices: [{ id: 1, position: { x: 1.0, y: 2.0, z: 3.0 } }],
        curves: [],
        surfaces: [],
    };
}

function tetrahedronModel(): PsModel {
    const model = emptyModel();
    model.vertices = [
        { id: 1, position: { x: 0, y: 0, z: 0 } },
        { id: 2, position: { x: 1, y: 0, z: 0 } },
        { id: 3, position: { x: 0, y: 1, z: 0 } },
        { id: 4, position: { x: 0, y: 0, z: 1 } },
    ];
    const triangles = [[1, 3, 2], [1, 2, 4], [2, 3, 4], [3, 1, 4]];
    for (const [index, triangle] of triangles.entries()) {
        const loop = { id: index + 1, edges: [] as number[], senses: [] as boolean[] };
        for (const [offset, start] of triangle.entries()) {
            const end = triangle[(offset + 1) % triangle.length];
            let edge = model.edges.find(candidate =>
                (candidate.startVertex === start && candidate.endVertex === end) ||
                (candidate.startVertex === end && candidate.endVertex === start));
            if (!edge) {
                const id = model.edges.length + 1;
                edge = { id, startVertex: start, endVertex: end, curve: id, sense: true };
                model.edges.push(edge);
                model.curves.push({ id, curveType: 'line', params: {
                    start: model.vertices[start - 1].position,
                    end: model.vertices[end - 1].position,
                } });
            }
            loop.edges.push(edge.id);
            loop.senses.push(edge.startVertex === start);
        }
        model.loops.push(loop);
        model.surfaces.push({ id: loop.id, surfaceType: 'plane', params: {} });
        model.faces.push({ id: loop.id, surface: loop.id, outerLoop: loop.id, innerLoops: [], sense: true });
    }
    model.shells.push({ id: 1, faces: [1, 2, 3, 4], closed: true });
    model.bodies.push({ id: 1, shells: [1] });
    return model;
}

describe('shell topology validation', () => {
    it('accepts a connected shell with opposite paired edge uses', () => {
        const model = tetrahedronModel();
        expect(isShellTopologicallyClosed(model, model.shells[0])).toBe(true);
        const entities = new ParasolidToStepMapper().mapModel(model);
        expect(entities.some(entity => entity.type === 'CLOSED_SHELL')).toBe(true);
        expect(entities.some(entity => entity.type === 'MANIFOLD_SOLID_BREP')).toBe(true);
    });

    it('preserves a shell with a missing face as a surface model', () => {
        const model = tetrahedronModel();
        model.shells[0].faces.pop();
        expect(isShellTopologicallyClosed(model, model.shells[0])).toBe(false);
        const types = new ParasolidToStepMapper().mapModel(model).map(entity => entity.type);
        expect(types).toContain('OPEN_SHELL');
        expect(types).toContain('SHELL_BASED_SURFACE_MODEL');
        expect(types).not.toContain('MANIFOLD_SOLID_BREP');
    });

    it('rejects broken traversal, missing references, duplicate IDs and repeated faces', () => {
        const mutations: Array<(model: PsModel) => void> = [
            model => { model.loops[0].senses[0] = !model.loops[0].senses[0]; },
            model => { model.loops[0].senses.pop(); },
            model => { model.edges[0].curve = 999; },
            model => { model.vertices.pop(); },
            model => { model.surfaces.pop(); },
            model => { model.edges.push(model.edges[0]); },
            model => { model.shells[0].faces.push(1); },
        ];
        for (const mutate of mutations) {
            const model = tetrahedronModel();
            mutate(model);
            expect(isShellTopologicallyClosed(model, model.shells[0])).toBe(false);
        }
    });

    it('does not promote an explicitly open shell to a solid', () => {
        const model = tetrahedronModel();
        model.shells[0].closed = false;
        const entities = new ParasolidToStepMapper().mapModel(model);
        expect(entities.some(entity => entity.type === 'MANIFOLD_SOLID_BREP')).toBe(false);
        expect(entities.some(entity => entity.type === 'SHELL_BASED_SURFACE_MODEL')).toBe(true);
    });

    it('preserves all shells of a body without guessing void ownership', () => {
        const model = tetrahedronModel();
        model.shells.push({ id: 2, faces: [1], closed: false });
        model.bodies[0].shells.push(2);
        const entities = new ParasolidToStepMapper().mapModel(model);
        const shells = entities.filter(entity => entity.type.endsWith('_SHELL'));
        const surface = entities.find(entity => entity.type === 'SHELL_BASED_SURFACE_MODEL');
        expect(surface!.attrs).toBe(`'',(#${shells[0].id},#${shells[1].id})`);
    });

    it('preserves the edge curve sense', () => {
        const model = tetrahedronModel();
        model.edges[0].sense = false;
        const edge = new ParasolidToStepMapper().mapModel(model).find(entity => entity.type === 'EDGE_CURVE');
        expect(edge!.attrs.endsWith(',.F.')).toBe(true);
    });
});

// ── mapModel ──────────────────────────────────────────────────────────────────

describe('ParasolidToStepMapper.mapModel', () => {
    it('returns an empty entity list for an empty model', () => {
        const mapper = new ParasolidToStepMapper();
        const entities = mapper.mapModel(emptyModel());
        expect(entities).toHaveLength(0);
    });

    it('emits CARTESIAN_POINT and VERTEX_POINT for each vertex', () => {
        const mapper = new ParasolidToStepMapper();
        const entities = mapper.mapModel(singleVertexModel());
        const types = entities.map(e => e.type);
        expect(types).toContain('CARTESIAN_POINT');
        expect(types).toContain('VERTEX_POINT');
    });

    it('assigns sequential IDs starting from 1', () => {
        const mapper = new ParasolidToStepMapper();
        const entities = mapper.mapModel(singleVertexModel());
        expect(entities[0].id).toBe(1);
        for (let i = 1; i < entities.length; i++) {
            expect(entities[i].id).toBe(entities[i - 1].id + 1);
        }
    });

    it('CARTESIAN_POINT attrs contain vertex coordinates', () => {
        const mapper = new ParasolidToStepMapper();
        const model = singleVertexModel();
        const entities = mapper.mapModel(model);
        const pt = entities.find(e => e.type === 'CARTESIAN_POINT');
        expect(pt).toBeDefined();
        expect(pt!.attrs).toContain('1');
        expect(pt!.attrs).toContain('2');
        expect(pt!.attrs).toContain('3');
    });

    it('IDs are reset across multiple mapModel calls', () => {
        const mapper = new ParasolidToStepMapper();
        mapper.mapModel(singleVertexModel());
        const second = mapper.mapModel(singleVertexModel());
        // IDs should start from 1 again
        expect(second[0].id).toBe(1);
    });

    it('emits standard complex unit and representation context records', () => {
        const entities = new ParasolidToStepMapper().mapModel(singleVertexModel());
        const output = ParasolidToStepMapper.toStepFile(entities);

        expect(output).toContain('(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));');
        expect(output).toContain('(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.));');
        expect(output).toContain('(NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT());');
        expect(output).toMatch(/\(GEOMETRIC_REPRESENTATION_CONTEXT\(3\) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT\(\(#\d+\)\) GLOBAL_UNIT_ASSIGNED_CONTEXT\(\(#\d+,#\d+,#\d+\)\) REPRESENTATION_CONTEXT\('Context3D',''\)\);/);
        expect(output).not.toContain('(LENGTH_UNIT,NAMED_UNIT,SI_UNIT)');
    });

    it('links PRODUCT to PRODUCT_CONTEXT rather than APPLICATION_CONTEXT', () => {
        const entities = new ParasolidToStepMapper().mapModel(singleVertexModel());
        const context = entities.find(entity => entity.type === 'PRODUCT_CONTEXT');
        const product = entities.find(entity => entity.type === 'PRODUCT');

        expect(context).toBeDefined();
        expect(product!.attrs.endsWith(`,(#${context!.id})`)).toBe(true);
    });

    it('uses perpendicular reference directions for X-axis and oblique cylinders', () => {
        for (const axis of [{ x: 1, y: 0, z: 0 }, { x: 1, y: 2, z: 3 }]) {
            const model = singleVertexModel();
            model.surfaces.push({ id: 1, surfaceType: 'cylinder', params: { axis, radius: 2 } });
            const entities = new ParasolidToStepMapper().mapModel(model);
            const cylinder = entities.find(entity => entity.type === 'CYLINDRICAL_SURFACE')!;
            const placementId = Number(cylinder.attrs.match(/#(\d+)/)![1]);
            const placement = entities.find(entity => entity.id === placementId)!;
            const references = [...placement.attrs.matchAll(/#(\d+)/g)].map(match => Number(match[1]));
            const directions = references.slice(1).map(id => {
                const direction = entities.find(entity => entity.id === id)!;
                return direction.attrs.match(/\(([^)]+)\)/)![1].split(',').map(Number);
            });
            const dot = directions[0].reduce((sum, component, index) => sum + component * directions[1][index], 0);
            expect(dot).toBeCloseTo(0, 12);
            expect(Math.hypot(...directions[1])).toBeCloseTo(1, 12);
        }
    });

    it('rejects non-finite coordinates and zero placement axes', () => {
        const model = singleVertexModel();
        model.vertices[0].position.x = Infinity;
        expect(() => new ParasolidToStepMapper().mapModel(model)).toThrow('finite coordinates');
        model.vertices[0].position.x = 0;
        model.surfaces.push({ id: 1, surfaceType: 'cylinder', params: { axis: { x: 0, y: 0, z: 0 } } });
        expect(() => new ParasolidToStepMapper().mapModel(model)).toThrow('placement axis');
    });

    it('rejects unsupported curves and incomplete lines instead of fabricating geometry', () => {
        const model = singleVertexModel();
        model.curves.push({ id: 1, curveType: 'unsupported', params: {} });
        expect(() => new ParasolidToStepMapper().mapModel(model)).toThrow('not supported yet');
        model.curves[0].curveType = 'bspline';
        expect(() => new ParasolidToStepMapper().mapModel(model)).toThrow('valid B-spline data');
        model.curves[0].curveType = 'line';
        expect(() => new ParasolidToStepMapper().mapModel(model)).toThrow('start and end points');
    });

    it('rejects unsupported surfaces instead of writing placeholder control points', () => {
        const model = singleVertexModel();
        model.surfaces.push({ id: 1, surfaceType: 'unsupported', params: {} });
        expect(() => new ParasolidToStepMapper().mapModel(model)).toThrow('not supported yet');
        model.surfaces[0].surfaceType = 'bspline';
        expect(() => new ParasolidToStepMapper().mapModel(model)).toThrow('valid B-spline surface data');
    });

    it('writes large and small values as STEP real literals', () => {
        const model = singleVertexModel();
        model.vertices[0].position = { x: 1e21, y: 1e-21, z: -1e22 };
        const point = new ParasolidToStepMapper().mapModel(model).find(entity => entity.type === 'CARTESIAN_POINT');
        expect(point!.attrs).toContain('1.E+21');
        expect(point!.attrs).toContain('E-21');
        expect(point!.attrs).toContain('-1.E+22');
    });

    it('normalizes degree-like cone half-angles to radians in STEP output', () => {
        const mapper = new ParasolidToStepMapper();
        const model: PsModel = {
            bodies: [{ id: 1, shells: [1] }],
            shells: [{ id: 1, faces: [1], closed: false }],
            faces: [{ id: 1, surface: 1, outerLoop: 1, innerLoops: [], sense: true }],
            loops: [{ id: 1, edges: [1, 2, 3], senses: [true, true, true] }],
            edges: [
                { id: 1, startVertex: 1, endVertex: 2, curve: 1, sense: true },
                { id: 2, startVertex: 2, endVertex: 3, curve: 2, sense: true },
                { id: 3, startVertex: 3, endVertex: 1, curve: 3, sense: true },
            ],
            vertices: [
                { id: 1, position: { x: 0, y: 0, z: 0 } },
                { id: 2, position: { x: 1, y: 0, z: 0 } },
                { id: 3, position: { x: 0, y: 1, z: 0 } },
            ],
            curves: [
                { id: 1, curveType: 'line', params: { start: { x: 0, y: 0, z: 0 }, end: { x: 1, y: 0, z: 0 } } },
                { id: 2, curveType: 'line', params: { start: { x: 1, y: 0, z: 0 }, end: { x: 0, y: 1, z: 0 } } },
                { id: 3, curveType: 'line', params: { start: { x: 0, y: 1, z: 0 }, end: { x: 0, y: 0, z: 0 } } },
            ],
            surfaces: [{
                id: 1,
                surfaceType: 'cone',
                params: {
                    origin: { x: 0, y: 0, z: 0 },
                    axis: { x: 0, y: 1, z: 0 },
                    radius: 2,
                    halfAngle: 59,
                },
            }],
        };

        const entities = mapper.mapModel(model);
        const cone = entities.find(e => e.type === 'CONICAL_SURFACE');

        expect(cone).toBeDefined();
        expect(cone!.attrs).toContain('1.02974425867665');
        expect(cone!.attrs).not.toContain(',59.0');
    });
});

// ── toStepFile ────────────────────────────────────────────────────────────────

describe('ParasolidToStepMapper.toStepFile', () => {
    it('produces a string starting with ISO-10303-21', () => {
        const output = ParasolidToStepMapper.toStepFile([]);
        expect(output.startsWith('ISO-10303-21;')).toBe(true);
    });

    it('contains the HEADER and ENDSEC markers', () => {
        const output = ParasolidToStepMapper.toStepFile([]);
        expect(output).toContain('HEADER;');
        expect(output).toContain('ENDSEC;');
    });

    it('contains the DATA section', () => {
        const output = ParasolidToStepMapper.toStepFile([]);
        expect(output).toContain('DATA;');
    });

    it('ends with END-ISO-10303-21', () => {
        const output = ParasolidToStepMapper.toStepFile([]);
        expect(output).toContain('END-ISO-10303-21;');
    });

    it('serialises entity instances correctly', () => {
        const entities = [
            { id: 1, type: 'CARTESIAN_POINT', attrs: "'',(0.,0.,0.)" },
            { id: 2, type: 'VERTEX_POINT', attrs: "'',#1" },
        ];
        const output = ParasolidToStepMapper.toStepFile(entities);
        expect(output).toContain("#1=CARTESIAN_POINT('',(0.,0.,0.));");
        expect(output).toContain("#2=VERTEX_POINT('',#1);");
    });

    it('embeds the provided file name in FILE_NAME', () => {
        const output = ParasolidToStepMapper.toStepFile([], 'my_model.stp');
        expect(output).toContain('my_model.stp');
    });

    it('escapes apostrophes in the file name', () => {
        const output = ParasolidToStepMapper.toStepFile([], "owner's model.stp");
        expect(output).toContain("FILE_NAME('owner''s model.stp'");
    });

    it('contains FILE_SCHEMA with AUTOMOTIVE_DESIGN', () => {
        const output = ParasolidToStepMapper.toStepFile([]);
        expect(output).toContain('AUTOMOTIVE_DESIGN');
    });
});
