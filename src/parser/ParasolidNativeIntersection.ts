// Translated from cadmpeg's brep/chart_refine.rs and index.rs; see NOTICE.
import type { PsCurve, PsPoint, PsSurface } from '../step/ParasolidToStepMapper.js';
import { add, cross, dot, fromPoint, NativeGeometryError, norm, projectNativeSurface, scale, sub, toPoint, unit } from './ParasolidNativeEvaluation.js';
import type { Vec3 } from './ParasolidNativeEvaluation.js';
import { NativeSpine } from './ParasolidNativeBlend.js';
import { NativeCursor, NativeReadError, type NativeNode } from './ParasolidNativeReader.js';

export interface NativeIntersectionUvSample {
    first?: [number, number];
    second?: [number, number];
}

export interface NativeIntersectionUvCache {
    uvType: 2 | 3 | 4;
    surfaces: [number, number];
    chartSamples: NativeIntersectionUvSample[];
    startLimit?: NativeIntersectionUvSample;
    endLimit?: NativeIntersectionUvSample;
}

export function readNativeIntersectionUv(curve: NativeNode, nodes: ReadonlyMap<number, NativeNode>): NativeIntersectionUvCache | undefined {
    const fail = (message: string): never => { throw new NativeReadError(message, curve.offset); };
    if (curve.kind !== 38) return fail('Native UV cache requires an intersection curve');
    const dataReference = curve.reference('intersection_data');
    if (dataReference === undefined || dataReference === 1) return undefined;
    const data = nodes.get(dataReference ?? 1);
    if (data?.kind !== 204) return fail('Unresolved native intersection parameter data');
    const uvType = data.scalar('uv_type');
    if (uvType !== 2 && uvType !== 3 && uvType !== 4) return undefined;
    const chart = nodes.get(curve.reference('chart') ?? 1);
    if (chart?.kind !== 40) return fail('Unresolved native intersection parameter chart');
    const points = chart.fields.get('hvec');
    const count = chart.scalar('chart_count');
    if (!points || points.type !== 'h' || count === undefined || !Number.isInteger(count) || count < 2 || count > 4096 || points.count !== count) {
        return fail('Unsupported native intersection parameter sample count');
    }
    const limits = ['start', 'end'].map(name => nodes.get(curve.reference(name) ?? 1));
    if (limits.some(limit => limit?.kind !== 41)) return fail('Unresolved native intersection parameter limit');
    if (limits.some(limit => ![76, 72, 84].includes(limit!.scalar('type') ?? 0))) return undefined;
    if (limits.some(limit => limit!.scalar('type') === 84 && (limit!.fields.get('hvec')?.type !== 'h' || limit!.fields.get('hvec')?.count !== 2))) {
        return fail('Unsupported native T-limit parameter layout');
    }
    const startExtra = limits[0]!.scalar('type') === 84 ? 1 : 0;
    const endExtra = limits[1]!.scalar('type') === 84 ? 1 : 0;
    const stride = uvType === 4 ? 4 : 2;
    const values = data.fields.get('values');
    const expected = (count + startExtra + endExtra) * stride;
    if (!values || values.type !== 'f' || values.count !== expected || values.bytes.length !== expected * 8) {
        return fail('Native intersection UV rows disagree with chart and limits');
    }
    for (let index = 0; index < expected; index++) {
        const value = values.bytes.readDoubleBE(index * 8);
        if (!Number.isFinite(value) || value === -31415800000000) return fail('Unsupported native intersection UV value');
    }
    const supportField = curve.fields.get('surface');
    if (!supportField || supportField.type !== 'p' || supportField.count !== 2) return fail('Unsupported native intersection UV supports');
    const cursor = new NativeCursor(supportField.bytes);
    const surfaces: [number, number] = [cursor.reference(), cursor.reference()];
    if (surfaces.some(surface => surface === 1 || !nodes.has(surface))) return fail('Unresolved native intersection UV support');
    const sample = (row: number): NativeIntersectionUvSample => {
        const offset = row * stride * 8;
        const pair = (relative: number): [number, number] => [values.bytes.readDoubleBE(offset + relative), values.bytes.readDoubleBE(offset + relative + 8)];
        return { first: uvType === 3 ? undefined : pair(0), second: uvType === 2 ? undefined : pair(uvType === 4 ? 16 : 0) };
    };
    return { uvType, surfaces, chartSamples: Array.from({ length: count }, (_, index) => sample(index + startExtra)),
        startLimit: startExtra ? sample(0) : undefined, endLimit: endExtra ? sample(count + startExtra) : undefined };
}

const TOLERANCE = 1e-5;
type Node = { parameter: number; point: Vec3; tangent: Vec3 };
const refuse = (): never => { throw new NativeGeometryError('The native intersection chart could not be refined within its source tolerance.'); };

export function reuseNativeClosedTrack(chart: PsCurve, track: PsCurve): PsCurve | undefined {
    const original = chart.params as { degree: number; controlPoints: PsPoint[]; knots: number[]; fitToleranceMm?: number };
    const fitted = track.params as { degree: number; controlPoints: PsPoint[]; knots: number[]; multiplicities: number[];
        weights?: number[]; fitToleranceMm?: number };
    if (chart.curveType !== 'bspline' || track.curveType !== 'bspline' || original.degree !== 1 ||
        !Number.isFinite(original.fitToleranceMm) || !(original.fitToleranceMm! > 0) ||
        !Number.isFinite(fitted.fitToleranceMm) || !(fitted.fitToleranceMm! > 0) || original.controlPoints.length < 4) return undefined;
    const first = fromPoint(original.controlPoints[0]);
    if (norm(sub(first, fromPoint(original.controlPoints[original.controlPoints.length - 1]))) !== 0) return undefined;
    const closure = norm(sub(fromPoint(fitted.controlPoints[0]), fromPoint(fitted.controlPoints[fitted.controlPoints.length - 1])));
    if (closure > fitted.fitToleranceMm! || fitted.fitToleranceMm! + closure > original.fitToleranceMm!) return undefined;
    const controls = fitted.controlPoints.map(point => ({ ...point }));
    controls[controls.length - 1] = { ...controls[0] };
    try {
        const closed = { ...track, params: { ...fitted, controlPoints: controls } };
        const spine = new NativeSpine(closed);
        const domain = spine.evaluator.domain;
        if (!domain || !spine.periodic) return undefined;
        const period = domain[1] - domain[0];
        const parameters = original.controlPoints.map(point => {
            const position = fromPoint(point);
            const parameter = spine.project(position);
            if (norm(sub(position, spine.point(parameter))) > original.fitToleranceMm!) return refuse();
            return parameter;
        });
        let winding = 0;
        let orientation = 0;
        for (let index = 1; index < parameters.length; index++) {
            let difference = parameters[index] - parameters[index - 1];
            difference -= Math.round(difference / period) * period;
            if (Math.abs(difference) < period * 1e-10) continue;
            if (Math.abs(difference) >= period * (0.5 - 1e-10)) return undefined;
            const sign = Math.sign(difference);
            if (orientation && sign !== orientation) return undefined;
            orientation = sign;
            winding += difference;
        }
        if (Math.abs(Math.abs(winding) - period) > period * 1e-6) return undefined;
        const start = original.knots[0];
        const end = original.knots[original.knots.length - 1];
        const reverse = orientation < 0;
        const knots = reverse ? [...fitted.knots].reverse().map(value => domain[0] + domain[1] - value) : fitted.knots;
        return { ...chart, params: { ...fitted, controlPoints: reverse ? controls.reverse() : controls,
            weights: reverse ? fitted.weights && [...fitted.weights].reverse() : fitted.weights,
            knots: knots.map(value => start + (value - domain[0]) / period * (end - start)),
            multiplicities: reverse ? [...fitted.multiplicities].reverse() : fitted.multiplicities,
            periodic: false, source: 'native-closed-blend-contact-track', storedChordalErrorMm: original.fitToleranceMm,
            fitToleranceMm: fitted.fitToleranceMm! + closure } };
    } catch (error) {
        if (error instanceof NativeGeometryError) return undefined;
        throw error;
    }
}

function piece(start: Node, end: Node): Vec3[] {
    if (!(end.parameter > start.parameter)) return refuse();
    const turning = Math.acos(Math.max(-1, Math.min(1, dot(start.tangent, end.tangent))));
    const handle = norm(sub(start.point, end.point)) / (3 * Math.cos(turning / 4) ** 2);
    return [start.point, add(start.point, scale(start.tangent, handle)), add(end.point, scale(end.tangent, -handle)), end.point];
}
function bezier(controls: Vec3[], fraction: number): Vec3 {
    const other = 1 - fraction;
    const weights = [other ** 3, 3 * other ** 2 * fraction, 3 * other * fraction ** 2, fraction ** 3];
    return controls.reduce<Vec3>((point, control, index) => add(point, scale(control, weights[index])), [0, 0, 0]);
}
function arcTangent(point: Vec3, neighbour: Vec3, tangent?: Vec3): Vec3 {
    const chord = unit(sub(point, neighbour));
    return tangent ? sub(scale(chord, 2 * dot(tangent, chord)), tangent) : chord;
}

function projectIntersection(point: Vec3, projections: Array<ReturnType<typeof projectNativeSurface>>): { point: Vec3; tangent: Vec3 } | undefined {
    let current = point;
    for (let iteration = 0; iteration < 32; iteration++) {
        const first = projections[0](current);
        const second = projections[1](current);
        const perpendicular = cross(first.normal, second.normal);
        if (dot(perpendicular, perpendicular) < 1e-8) return undefined;
        const firstSquared = dot(first.normal, first.normal);
        const mixed = dot(first.normal, second.normal);
        const secondSquared = dot(second.normal, second.normal);
        const firstResidual = dot(first.normal, sub(first.point, current));
        const secondResidual = dot(second.normal, sub(second.point, current));
        const determinant = firstSquared * secondSquared - mixed * mixed;
        const firstStep = (firstResidual * secondSquared - secondResidual * mixed) / determinant;
        const secondStep = (secondResidual * firstSquared - mixed * firstResidual) / determinant;
        const next = add(current, add(scale(first.normal, firstStep), scale(second.normal, secondStep)));
        if (!next.every(Number.isFinite)) return undefined;
        const distance = norm(sub(next, current));
        current = next;
        if (distance <= 1e-11) {
            if (projections.some(project => norm(sub(project(current).point, current)) > 1e-8)) return undefined;
            return { point: current, tangent: unit(perpendicular) };
        }
    }
    return undefined;
}

export function traceNativeIntersection(id: number, supports: [PsSurface, PsSurface], start: PsPoint, end: PsPoint): PsCurve | undefined {
    if (supports.some(surface => !['plane', 'cylinder', 'cone', 'sphere', 'torus'].includes(surface.surfaceType))) return undefined;
    try {
        const projections = supports.map(projectNativeSurface);
        const first = projectIntersection(fromPoint(start), projections);
        const last = projectIntersection(fromPoint(end), projections);
        if (!first || !last || norm(sub(first.point, fromPoint(start))) > TOLERANCE || norm(sub(last.point, fromPoint(end))) > TOLERANCE) return undefined;
        const chord = norm(sub(last.point, first.point));
        if (!(chord > 1e-11)) return undefined;
        const step = chord / 32;
        const points = [first.point];
        let current = first;
        let tangent = dot(first.tangent, sub(last.point, first.point)) < 0 ? scale(first.tangent, -1) : first.tangent;
        while (norm(sub(last.point, current.point)) > step * 1.5) {
            if (points.length >= 4096) return undefined;
            const next = projectIntersection(add(current.point, scale(tangent, step)), projections);
            if (!next || norm(sub(next.point, current.point)) < step * 0.25) return undefined;
            tangent = dot(next.tangent, tangent) < 0 ? scale(next.tangent, -1) : next.tangent;
            points.push(next.point);
            current = next;
        }
        points.push(last.point);
        const parameters = [0];
        for (let index = 1; index < points.length; index++) parameters.push(parameters[index - 1] + norm(sub(points[index], points[index - 1])));
        const chart: PsCurve = { id, curveType: 'bspline', params: { degree: 1, controlPoints: points.map(toPoint), knots: parameters,
            multiplicities: parameters.map((_, index) => index === 0 || index === parameters.length - 1 ? 2 : 1), fitToleranceMm: TOLERANCE } };
        const refined = refineNativeChart(chart, supports);
        if (refined) refined.params = { ...(refined.params as object), source: 'native-traced-intersection' };
        return refined;
    } catch (error) {
        if (error instanceof NativeGeometryError) return undefined;
        throw error;
    }
}

export function refineNativeChart(chart: PsCurve, supports: [PsSurface, PsSurface],
    options: { trackPoint?: (point: Vec3) => { point: Vec3; tangent: Vec3 } } = {}): PsCurve | undefined {
    const params = chart.params as { degree: number; controlPoints: PsPoint[]; knots: number[]; multiplicities: number[];
        weights?: number[]; periodic?: boolean; fitToleranceMm?: number };
    if (params.degree !== 1 || params.weights || params.periodic || !Number.isFinite(params.fitToleranceMm) ||
        supports.some(surface => !['plane', 'cylinder', 'cone', 'sphere', 'torus', 'bspline'].includes(surface.surfaceType))) return undefined;
    try {
        const projections = supports.map(projectNativeSurface);
        const onSupports = (point: Vec3) => Math.max(...projections.map(project => norm(sub(project(point).point, point))));
        const project = (point: Vec3) => options.trackPoint ? options.trackPoint(point) : projectIntersection(point, projections);
        const stored = params.controlPoints.map((point, index) => {
            const original = fromPoint(point);
            const projected = project(original);
            if (!projected && onSupports(original) > TOLERANCE) return refuse();
            return { parameter: params.knots[index], point: projected?.point ?? original, tangent: projected?.tangent };
        });
        const originalFirst = fromPoint(params.controlPoints[0]);
        const originalLast = fromPoint(params.controlPoints[params.controlPoints.length - 1]);
        if (norm(sub(originalFirst, originalLast)) === 0) stored[stored.length - 1].point = stored[0].point;
        const nodes = stored.map((node, index): Node => {
            const neighbour = stored[index + 1] ?? stored[index - 1];
            const toward = index + 1 < stored.length ? sub(neighbour.point, node.point) : sub(node.point, neighbour.point);
            let tangent = node.tangent ?? arcTangent(node.point, neighbour.point, neighbour.tangent);
            if (dot(tangent, toward) < 0) tangent = scale(tangent, -1);
            return { ...node, tangent };
        });
        const departure = (start: Node, end: Node) => {
            const controls = piece(start, end);
            let error = 0;
            let measuredOnSupports = false;
            for (const fraction of [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]) {
                const sample = bezier(controls, fraction);
                const exact = project(sample);
                if (!exact) measuredOnSupports = true;
                error = Math.max(error, exact ? norm(sub(exact.point, sample)) : onSupports(sample));
            }
            return { error, measuredOnSupports };
        };
        const refined = [nodes[0]];
        let chordError = 0;
        const split = (start: Node, end: Node, depth: number, parent?: number): void => {
            const current = departure(start, end);
            const stalled = current.measuredOnSupports && parent !== undefined && current.error > parent * 0.5;
            if (current.error <= TOLERANCE || ((stalled || depth >= 10) && current.error <= 1e-3)) {
                chordError = Math.max(chordError, current.error); refined.push(end); return;
            }
            if (stalled || depth >= 10 || refined.length >= 1024) return refuse();
            const midpoint = bezier(piece(start, end), 0.5);
            const exact = project(midpoint);
            let tangent = exact?.tangent ?? arcTangent(midpoint, start.point, start.tangent);
            if (dot(tangent, sub(end.point, start.point)) < 0) tangent = scale(tangent, -1);
            const middle: Node = { parameter: (start.parameter + end.parameter) / 2, point: exact?.point ?? midpoint, tangent };
            split(start, middle, depth + 1, current.error);
            split(middle, end, depth + 1, current.error);
        };
        let from = 0;
        while (from < nodes.length - 1) {
            let reach: { index: number; error: number } | undefined;
            for (let to = from + 1; to < nodes.length; to++) {
                const current = departure(nodes[from], nodes[to]);
                if (current.error > TOLERANCE) break;
                reach = { index: to, error: current.error };
            }
            if (reach) { refined.push(nodes[reach.index]); chordError = Math.max(chordError, reach.error); from = reach.index; }
            else { split(nodes[from], nodes[from + 1], 0); from++; }
            if (refined.length > 1024) return refuse();
        }
        const tolerance = params.fitToleranceMm!;
        if (chordError > tolerance || norm(sub(refined[0].point, originalFirst)) > tolerance ||
            norm(sub(refined[refined.length - 1].point, originalLast)) > tolerance) return undefined;
        const controls = [refined[0].point];
        for (let index = 1; index < refined.length; index++) controls.push(...piece(refined[index - 1], refined[index]).slice(1));
        return { ...chart, params: { degree: 3, controlPoints: controls.map(toPoint), knots: refined.map(node => node.parameter),
            multiplicities: refined.map((_, index) => index === 0 || index === refined.length - 1 ? 4 : 3), periodic: false,
            source: 'refined-native-intersection-chart', storedChordalErrorMm: tolerance, fitToleranceMm: Math.max(chordError, TOLERANCE) } };
    } catch (error) {
        if (error instanceof NativeGeometryError) return undefined;
        throw error;
    }
}