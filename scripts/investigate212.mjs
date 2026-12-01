#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { SldprtContainerParser } from '../dist/parser/SldprtContainerParser.js';
import { NativeCursor, readNativeRecords } from '../dist/parser/ParasolidNativeReader.js';
import { convertSldprtToStep } from '../dist/step/convertSldprtToStep.js';
import { NativeSpine, readNativeBlend } from '../dist/parser/ParasolidNativeBlend.js';
import { evaluateNativeCurve, projectNativeSurface, dot, norm, sub } from '../dist/parser/ParasolidNativeEvaluation.js';

const [file, index] = process.argv.slice(2);
if (!file || !index) throw new Error('Usage: node scripts/investigate212.mjs part.SLDPRT blend-id');
const extraction = SldprtContainerParser.extractParasolid(readFileSync(file));
if (!extraction) throw new Error('No Parasolid stream found.');
const { nodes } = readNativeRecords(extraction.data);
if (index === '--edges') {
    const { model } = convertSldprtToStep(readFileSync(file), 'probe.step', { topology: 'native' });
    const vertices = new Map(model.vertices.map(vertex => [vertex.id, [vertex.position.x, vertex.position.y, vertex.position.z]]));
    const curves = new Map(model.curves.map(curve => [curve.id, curve]));
    const edges = new Map(model.edges.map(edge => [edge.id, edge]));
    const loops = new Map(model.loops.map(loop => [loop.id, loop]));
    const surfaces = new Map(model.surfaces.map(surface => [surface.id, surface]));
    const projectors = new Map();
    const report = [];
    for (const face of model.faces) {
        const surface = surfaces.get(face.surface);
        if (!projectors.has(surface.id)) projectors.set(surface.id, projectNativeSurface(surface));
        const project = projectors.get(surface.id);
        for (const loopId of [face.outerLoop, ...face.innerLoops]) for (const edgeId of loops.get(loopId).edges) {
            const edge = edges.get(edgeId);
            const curve = curves.get(edge.curve);
            const spine = new NativeSpine(curve);
            const start = spine.project(vertices.get(edge.startVertex));
            let end = spine.project(vertices.get(edge.endVertex));
            if (spine.periodic && spine.evaluator.domain) {
                const period = spine.evaluator.domain[1] - spine.evaluator.domain[0];
                if (edge.sense && end <= start + 1e-12) end += period;
                if (!edge.sense && end >= start - 1e-12) end -= period;
            }
            let gap = 0;
            let error;
            try {
                for (let sample = 0; sample <= 32; sample++) {
                    const point = spine.point(start + (end - start) * sample / 32);
                    gap = Math.max(gap, norm(sub(point, project(point).point)));
                }
            } catch (failure) { error = failure.message; }
            report.push({ face: face.id, edge: edge.id, curve: curve.id, type: curve.curveType, source: curve.params.source,
                surface: surface.id, carrier: surface.params.sourceCarrierId, surfaceType: surface.surfaceType, gap, error });
        }
    }
    report.sort((first, second) => second.gap - first.gap);
    console.log(JSON.stringify(report, null, 2));
    process.exit(0);
}
if (index === '--coverage') {
    const { model } = convertSldprtToStep(readFileSync(file), 'probe.step', { topology: 'native' });
    const spines = new Set([...nodes.values()].filter(node => node.kind === 56).map(node => node.reference('spine')));
    const projections = new Map();
    const report = model.curves.filter(curve => nodes.get(curve.id)?.kind === 38).map(curve => {
        const field = nodes.get(curve.id).fields.get('surface');
        const cursor = new NativeCursor(field.bytes);
        const ids = [cursor.reference(), cursor.reference()];
        const evaluator = evaluateNativeCurve(curve);
        const gaps = ids.map(id => {
            const support = model.surfaces.find(surface => surface.id === id || surface.params.sourceCarrierId === id);
            if (!support) return null;
            if (!projections.has(support.id)) projections.set(support.id, projectNativeSurface(support));
            const project = projections.get(support.id);
            let gap = 0;
            try {
                for (let index = 0; index <= 8; index++) {
                    const domain = evaluator.domain;
                    const point = evaluator.point(domain[0] + (domain[1] - domain[0]) * index / 8);
                    gap = Math.max(gap, norm(sub(point, project(point).point)));
                }
                return gap;
            } catch (error) { return error.message; }
        });
        return { id: curve.id, source: curve.params.source, spine: spines.has(curve.id), tolerance: curve.params.fitToleranceMm,
            supports: ids.map(id => {
                const source = nodes.get(id);
                const blend = source?.kind === 59 ? source.reference('blend') : undefined;
                return [id, source?.kind, blend, source?.scalar('boundary'),
                    blend === undefined ? undefined : model.surfaces.filter(surface => surface.params.sourceCarrierId === blend).length];
            }), gaps };
    });
    console.log(JSON.stringify(report, null, 2));
    process.exit(0);
}
const node = id => { const result = nodes.get(id); if (!result) throw new Error(`Missing native node ${id}`); return result; };
const point = values => ({ x: values[0], y: values[1], z: values[2] });
const array = (source, name, count, integer = false) => {
    const field = source.fields.get(name);
    if (!field || field.count > 400000) throw new Error(`Unsupported array ${name}`);
    return Array.from({ length: count ?? field.count }, (_, offset) => integer ? field.bytes.readUInt16BE(offset * 2) : field.bytes.readDoubleBE(offset * 8));
};
function surface(source) {
    if (source.kind === 50) return { id: source.index, surfaceType: 'plane', params: {
        origin: point(source.vector('pvec').map(value => value * 1000)), normal: point(source.vector('normal')), refDirection: point(source.vector('x_axis')),
    } };
    if (source.kind !== 124) throw new Error(`Unsupported probe surface ${source.kind}`);
    const descriptor = node(source.reference('nurbs'));
    const axes = ['u_', 'v_'].map(prefix => {
        const count = descriptor.scalar(`n_${prefix}knots`);
        return { count: descriptor.scalar(`n_${prefix}vertices`), degree: descriptor.scalar(`${prefix}degree`),
            knots: array(node(descriptor.reference(`${prefix}knots`)), 'knots', count),
            multiplicities: array(node(descriptor.reference(`${prefix}knot_mult`)), 'mult', count, true) };
    });
    const dimension = descriptor.scalar('vertex_dim');
    const values = array(node(descriptor.reference('bspline_vertices')), 'vertices');
    const controls = [];
    const weights = [];
    for (let offset = 0; offset < values.length; offset += dimension) {
        const weight = dimension === 4 ? values[offset + 3] : 1;
        controls.push(point(values.slice(offset, offset + 3).map(value => value / weight * 1000)));
        weights.push(weight);
    }
    return { id: source.index, surfaceType: 'bspline', params: {
        uDegree: axes[0].degree, vDegree: axes[1].degree, uKnots: axes[0].knots, vKnots: axes[1].knots,
        uMultiplicities: axes[0].multiplicities, vMultiplicities: axes[1].multiplicities,
        controlPoints: Array.from({ length: axes[0].count }, (_, offset) => controls.slice(offset * axes[1].count, (offset + 1) * axes[1].count)),
        weights: Array.from({ length: axes[0].count }, (_, offset) => weights.slice(offset * axes[1].count, (offset + 1) * axes[1].count)),
    } };
}
const blend = readNativeBlend(node(Number(index)));
const supports = blend.supports.map(id => surface(node(id)));
const projections = supports.map(projectNativeSurface);
const spine = node(blend.spine);
const chart = node(spine.reference('chart'));
const field = chart.fields.get('hvec');
const points = Array.from({ length: field.count }, (_, index) => [0, 8, 16].map(offset => field.bytes.readDoubleBE(index * 24 + offset) * 1000));
console.log(JSON.stringify({ blend, supports, samples: points.map((point, index) => ({ index, point, feet: projections.map(project => {
    const foot = project(point);
    const residual = sub(point, foot.point);
    return { ...foot, distance: norm(residual), normalDistance: dot(residual, foot.normal) };
}) })) }, null, 2));