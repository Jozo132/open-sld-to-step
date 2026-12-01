// Adapted from cadmpeg's brep/blend.rs (Apache-2.0); see NOTICE.
import { NativeCursor, NativeNode, NativeReadError } from './ParasolidNativeReader.js';
import type { PsCurve, PsSurface } from '../step/ParasolidToStepMapper.js';
import { add, cross, dot, evaluateNativeCurve, norm, projectNativeSurface, scale, sub, toPoint, unit } from './ParasolidNativeEvaluation.js';
import type { CurveEvaluation, Range, Vec3 } from './ParasolidNativeEvaluation.js';

export interface NativeBlend {
    kind: 'rolling-ball' | 'support-pair';
    supports: readonly [number, number];
    firstIsPair: boolean;
    spine: number;
    signedRadius: number;
    reversed: readonly [boolean, boolean];
}

export function readNativeBlend(node: NativeNode): NativeBlend {
    const fail = (): never => { throw new NativeReadError(`Native node ${node.index}: unsupported rolling-ball construction`, node.offset); };
    const selector = node.scalar('blend_type');
    if (node.kind !== 56 || ![43, 45].includes(node.scalar('sense') ?? 0) || (selector !== 69 && selector !== 82)) return fail();
    const surfaces = node.fields.get('surface');
    const range = node.fields.get('range');
    const sides = node.fields.get('thumb_weight');
    if (surfaces?.type !== 'p' || surfaces.count !== 2 || range?.type !== 'f' || range.count !== 2 || sides?.type !== 'f' || sides.count !== 2) return fail();
    const cursor = new NativeCursor(surfaces.bytes);
    const supports = [cursor.reference(), cursor.reference()] as const;
    const spine = node.reference('spine');
    if (supports.some(reference => reference <= 1) || spine === undefined || spine <= 1) return fail();
    const radii = [range.bytes.readDoubleBE(), range.bytes.readDoubleBE(8)];
    const weights = [sides.bytes.readDoubleBE(), sides.bytes.readDoubleBE(8)];
    if (![...radii, ...weights].every(Number.isFinite) || weights.some(weight => Math.abs(Math.abs(weight) - 1) > 1e-12)) return fail();
    const pair = selector === 82 && radii.every(radius => Math.abs(radius) <= Number.EPSILON);
    if (!pair && (Math.abs(radii[0]) <= Number.EPSILON || Math.abs(Math.abs(radii[0]) - Math.abs(radii[1])) > 1e-12)) return fail();
    const signedRadius = radii[0] * 1000;
    if (!Number.isFinite(signedRadius)) return fail();
    return { kind: pair ? 'support-pair' : 'rolling-ball', supports, firstIsPair: selector === 69, spine, signedRadius,
        reversed: [weights[0] < 0, (weights[1] < 0) !== ((radii[0] < 0) !== (radii[1] < 0))] };
}

const lerp = (range: Range, fraction: number) => range[0] + (range[1] - range[0]) * fraction;
const modulo = (value: number, period: number) => ((value % period) + period) % period;
const fitFailure = (reason = 'the stored construction does not admit a fitted section'): never => {
    throw new Error(`Native rolling-ball sections do not fit within tolerance: ${reason}.`);
};

export class NativeSpine {
    readonly evaluator: CurveEvaluation;
    readonly periodic: boolean;
    constructor(curve: PsCurve) {
        this.evaluator = evaluateNativeCurve(curve);
        const domain = this.evaluator.domain;
        this.periodic = this.evaluator.periodic || (domain !== undefined &&
            norm(sub(this.evaluator.point(domain[0]), this.evaluator.point(domain[1]))) <= Math.max(1, norm(this.evaluator.point(domain[0]))) * Number.EPSILON * 1024);
    }
    point(parameter: number): Vec3 {
        const domain = this.evaluator.domain;
        return this.evaluator.point(this.periodic && domain ? domain[0] + modulo(parameter - domain[0], domain[1] - domain[0]) : parameter);
    }
    project(point: Vec3): number {
        const domain = this.evaluator.domain;
        if (!domain) {
            const origin = this.point(0);
            const direction = sub(this.point(1), origin);
            return dot(sub(point, origin), direction) / dot(direction, direction);
        }
        let nearest = Infinity;
        let station = 0;
        for (let index = 0; index <= 256; index++) {
            const distance = norm(sub(this.point(lerp(domain, index / 256)), point));
            if (distance < nearest) { nearest = distance; station = index; }
        }
        const step = (domain[1] - domain[0]) / 256;
        const center = lerp(domain, station / 256);
        let low = this.periodic ? center - step : Math.max(domain[0], center - step);
        let high = this.periodic ? center + step : Math.min(domain[1], center + step);
        const ratio = (Math.sqrt(5) - 1) / 2;
        for (let iteration = 0; iteration < 80; iteration++) {
            const left = high - ratio * (high - low);
            const right = low + ratio * (high - low);
            if (norm(sub(this.point(left), point)) <= norm(sub(this.point(right), point))) high = right;
            else low = left;
        }
        const parameter = (low + high) / 2;
        return this.periodic ? domain[0] + modulo(parameter - domain[0], domain[1] - domain[0]) : parameter;
    }
    extent(parameters: number[]): Range {
        const sorted = [...parameters].sort((left, right) => left - right);
        const low = sorted[0];
        const high = sorted[sorted.length - 1];
        const domain = this.evaluator.domain;
        let extent: Range = [low, high];
        if (this.periodic && domain) {
            const period = domain[1] - domain[0];
            let gap = [low + period - high, high, low + period];
            for (let index = 1; index < sorted.length; index++) {
                if (sorted[index] - sorted[index - 1] > gap[0]) gap = [sorted[index] - sorted[index - 1], sorted[index - 1], sorted[index]];
            }
            extent = gap[0] <= period * 0.125 ? [gap[2], gap[2] + period] : [gap[2], gap[1] < gap[2] ? gap[1] + period : gap[1]];
        }
        if (!extent.every(Number.isFinite) || extent[0] >= extent[1]) return fitFailure();
        return extent;
    }
    widen(extent: Range): Range {
        const margin = (extent[1] - extent[0]) * 0.05;
        const domain = this.evaluator.domain;
        if (!domain) return [extent[0] - margin, extent[1] + margin];
        if (!this.periodic) return [Math.max(domain[0], extent[0] - margin), Math.min(domain[1], extent[1] + margin)];
        const period = domain[1] - domain[0];
        return extent[1] - extent[0] + margin * 2 >= period ? [extent[0], extent[0] + period] : [extent[0] - margin, extent[1] + margin];
    }
    within(parameter: number, extent: Range): number {
        const domain = this.evaluator.domain;
        const value = this.periodic && domain ? extent[0] + modulo(parameter - extent[0], domain[1] - domain[0]) : parameter;
        return Math.max(extent[0], Math.min(extent[1], value));
    }
}

type Homogeneous = [number, number, number, number];
type Section = { center: Vec3; contacts: [Vec3, Vec3]; seeds: Array<Range | undefined>; deviation: number; reversed?: boolean };
type Patch = { range: Range; poles: Homogeneous[][]; error: number };
export interface NativeBlendInputs {
    spine: PsCurve;
    supports: [PsSurface, PsSurface];
    radius: number;
    boundary: Vec3[];
    vertices: Vec3[];
    tolerance: number;
}

function sectionPoles(section: Section): Homogeneous[] {
    const [start, end] = section.contacts;
    const first = sub(start, section.center);
    const second = sub(end, section.center);
    const angle = Math.atan2(norm(cross(first, second)), dot(first, second));
    if (!Number.isFinite(angle) || angle > Math.PI - 1e-6) return fitFailure('the contact arc reaches a half turn');
    const weight = Math.cos(angle / 2);
    const middle = add(section.center, scale(unit(add(unit(first), unit(second))), (norm(first) + norm(second)) / (2 * weight)));
    return [[...start, 1], [...scale(middle, weight), weight], [...end, 1]];
}

function patchPoint(poles: Homogeneous[][], along: number, across: number): Vec3 {
    const rest = 1 - along;
    const cubic = [rest ** 3, 3 * rest ** 2 * along, 3 * rest * along ** 2, along ** 3];
    const quadratic = [(1 - across) ** 2, 2 * (1 - across) * across, across ** 2];
    const sum = [0, 0, 0, 0];
    for (let row = 0; row < 4; row++) for (let column = 0; column < 3; column++) for (let lane = 0; lane < 4; lane++) {
        sum[lane] += poles[row][column][lane] * cubic[row] * quadratic[column];
    }
    if (!(sum[3] > 0) || !sum.every(Number.isFinite)) return fitFailure();
    return [sum[0] / sum[3], sum[1] / sum[3], sum[2] / sum[3]];
}

function arcDistance(point: Vec3, section: Section): number {
    const [start, end] = section.contacts;
    const first = sub(start, section.center);
    const second = sub(end, section.center);
    const ends = Math.min(norm(sub(point, start)), norm(sub(point, end)));
    const perpendicular = cross(first, second);
    if (norm(perpendicular) === 0 || norm(first) === 0) return ends;
    const normal = unit(perpendicular);
    const offset = sub(point, section.center);
    const height = dot(offset, normal);
    const planar = sub(offset, scale(normal, height));
    const angle = Math.atan2(norm(perpendicular), dot(first, second));
    const position = Math.atan2(dot(cross(unit(first), planar), normal), dot(unit(first), planar));
    return position < 0 || position > angle ? ends : Math.hypot(height, norm(planar) - (norm(first) + norm(second)) / 2);
}

function solveBlendOver(inputs: NativeBlendInputs, spine: NativeSpine, extent: Range, offsetPlanes = false) {
    const projections = inputs.supports.map(projectNativeSurface);
    const sections = new Map<number, Section>();
    const section = (parameter: number): Section => {
        const cached = sections.get(parameter);
        if (cached) return cached;
        if (sections.size > 8192) return fitFailure();
        const stored = spine.point(parameter);
        const step = (extent[1] - extent[0]) * 1e-6;
        const tangent = unit(sub(spine.point(Math.min(extent[1], parameter + step)), spine.point(Math.max(extent[0], parameter - step))));
        let seeds: Array<Range | undefined> = [undefined, undefined];
        let closest = Infinity;
        for (const [station, previous] of sections) if (Math.abs(station - parameter) < closest) {
            closest = Math.abs(station - parameter); seeds = [...previous.seeds];
        }
        let center = stored;
        let best: Section | undefined;
        for (let iteration = 0; iteration < (offsetPlanes ? 32 : 16); iteration++) {
            const feet = projections.map((project, index) => project(center, seeds[index]));
            seeds = feet.map(foot => foot.parameters);
            const contacts: [Vec3, Vec3] = [feet[0].point, feet[1].point];
            const residuals = contacts.map(point => inputs.radius - norm(sub(center, point)));
            const deviation = Math.max(...residuals.map(Math.abs));
            if (!best || deviation < best.deviation) best = { center, contacts, seeds, deviation };
            if (deviation <= inputs.radius * 1e-10) break;
            if (offsetPlanes) {
                const [first, second] = feet.map(foot => foot.normal);
                const residuals = feet.map(foot => {
                    const side = dot(sub(center, foot.point), foot.normal) < 0 ? -1 : 1;
                    return dot(foot.normal, sub(add(foot.point, scale(foot.normal, side * inputs.radius)), center));
                });
                const firstSquared = dot(first, first);
                const mixed = dot(first, second);
                const secondSquared = dot(second, second);
                let movement: Vec3;
                const perpendicular = cross(first, second);
                if (dot(perpendicular, perpendicular) < 1e-8) {
                    const firstDistance = residuals[0] / Math.sqrt(firstSquared);
                    const secondDistance = residuals[1] / Math.sqrt(secondSquared);
                    const flip = mixed < 0 ? -1 : 1;
                    if (Math.abs(firstDistance - flip * secondDistance) > 1e-7) return fitFailure('the offset support planes do not coincide at tangential contact');
                    movement = scale(first, (firstDistance + flip * secondDistance) / (2 * Math.sqrt(firstSquared)));
                } else {
                    const determinant = firstSquared * secondSquared - mixed * mixed;
                    movement = add(scale(first, (residuals[0] * secondSquared - residuals[1] * mixed) / determinant),
                        scale(second, (residuals[1] * firstSquared - residuals[0] * mixed) / determinant));
                }
                center = add(center, movement);
                if (!center.every(Number.isFinite)) return fitFailure('the offset-plane center solve left the finite range');
                continue;
            }
            const first = unit(sub(center, contacts[0]));
            const second = unit(sub(center, contacts[1]));
            const determinant = dot(first, cross(second, tangent));
            if (!Number.isFinite(determinant) || Math.abs(determinant) <= Number.EPSILON) return fitFailure('the support distances are not transverse');
            center = add(center, scale(add(scale(cross(second, tangent), residuals[0]), scale(cross(tangent, first), residuals[1])), 1 / determinant));
        }
        if (!best || best.deviation > inputs.radius * (offsetPlanes ? 1e-6 : 1e-3) || (!offsetPlanes && norm(sub(best.center, stored)) > inputs.radius)) {
            return fitFailure(`the section center does not reach both supports near the stored spine (contact error ${best?.deviation ?? Infinity} mm, center shift ${best ? norm(sub(best.center, stored)) : Infinity} mm, radius ${inputs.radius} mm)`);
        }
        best.reversed = dot(cross(sub(best.contacts[0], best.center), sub(best.contacts[1], best.center)), tangent) > 0;
        if (best.reversed) best.contacts.reverse();
        sections.set(parameter, best);
        return best;
    };
    const fit = (range: Range): Patch => {
        const nodes = [0, 1 / 3, 2 / 3, 1].map(fraction => sectionPoles(section(lerp(range, fraction))));
        const coefficients = [[1, 0, 0, 0], [-5 / 6, 3, -1.5, 1 / 3], [1 / 3, -1.5, 3, -5 / 6], [0, 0, 0, 1]];
        const poles: Homogeneous[][] = coefficients.map(weights => [0, 1, 2].map(column => {
            const value = [0, 1, 2, 3].map(lane => weights.reduce((sum, weight, index) => sum + weight * nodes[index][column][lane], 0));
            if (value[3] <= 0 || !value.every(Number.isFinite)) return fitFailure();
            return value as Homogeneous;
        }));
        let error = 0;
        for (const along of [1 / 6, 0.5, 5 / 6]) {
            const exact = section(lerp(range, along));
            for (const across of [0, 0.25, 0.5, 0.75, 1]) error = Math.max(error, arcDistance(patchPoint(poles, along, across), exact));
        }
        return { range, poles, error };
    };
    const breaks = new Set<number>(extent);
    const period = spine.periodic && spine.evaluator.domain ? spine.evaluator.domain[1] - spine.evaluator.domain[0] : 0;
    for (const knot of spine.evaluator.knots) for (const shift of [-1, 0, 1, 2]) {
        const candidate = knot + shift * period;
        if (candidate > extent[0] && candidate < extent[1]) breaks.add(candidate);
    }
    const sorted = [...breaks].sort((left, right) => left - right);
    const pieces = Math.max(1, Math.ceil(4 / (sorted.length - 1)));
    const pending: Range[] = [];
    for (let index = 1; index < sorted.length; index++) for (let piece = 0; piece < pieces; piece++) {
        const range: Range = [sorted[index - 1], sorted[index]];
        pending.push([lerp(range, piece / pieces), lerp(range, (piece + 1) / pieces)]);
    }
    pending.reverse();
    const patches: Patch[] = [];
    while (pending.length) {
        if (pending.length + patches.length > 512) return fitFailure('the 512-patch limit was reached');
        const range = pending.pop()!;
        const patch = fit(range);
        if (patch.error <= inputs.tolerance) patches.push(patch);
        else {
            const middle = lerp(range, 0.5);
            if (middle <= range[0] || middle >= range[1]) return fitFailure();
            pending.push([middle, range[1]], [range[0], middle]);
        }
    }
    patches.sort((left, right) => left.range[0] - right.range[0]);
    const rows = patches.flatMap((patch, index) => patch.poles.slice(index === 0 ? 0 : 1));
    const knots = [patches[0].range[0], ...patches.map(patch => patch.range[1])];
    const fitToleranceMm = Math.max(...patches.map(patch => patch.error)) + Math.max(...[...sections.values()].map(section => section.deviation));
    const surface: PsSurface = { id: 0, surfaceType: 'bspline', params: {
        uDegree: 3, vDegree: 2, uKnots: knots, vKnots: [0, 1],
        uMultiplicities: knots.map((_, index) => index === 0 || index === knots.length - 1 ? 4 : 3), vMultiplicities: [3, 3],
        uPeriodic: false, vPeriodic: false,
        controlPoints: rows.map(row => row.map(pole => toPoint([pole[0] / pole[3], pole[1] / pole[3], pole[2] / pole[3]]))),
        weights: rows.map(row => row.map(pole => pole[3])), source: 'native-rolling-ball-fit', centerSolver: offsetPlanes ? 'offset-planes' : 'spine-normal-sections', fitToleranceMm,
    } };
    const project = projectNativeSurface(surface);
    for (const vertex of inputs.vertices) {
        const along = spine.within(spine.project(vertex), extent);
        let miss = Infinity;
        for (const seed of [[along, 0], [along, 0.5], [along, 1], undefined] as Array<Range | undefined>) {
            miss = Math.min(miss, norm(sub(project(vertex, seed).point, vertex)));
        }
        if (miss > fitToleranceMm + 1e-5) return fitFailure(`the cache misses a face vertex by ${miss} mm`);
    }
    const midpoint = section(lerp(extent, 0.5));
    const order = midpoint.reversed ? [2, 0] : [0, 2];
    const trackCurves: PsCurve[] = order.map(column => ({ id: 0, curveType: 'bspline', params: {
        degree: 3, knots, multiplicities: knots.map((_, index) => index === 0 || index === knots.length - 1 ? 4 : 3),
        controlPoints: rows.map(row => toPoint([row[column][0] / row[column][3], row[column][1] / row[column][3], row[column][2] / row[column][3]])),
        weights: rows.map(row => row[column][3]),
        fitToleranceMm,
    } }));
    const tracks = trackCurves.map(curve => new NativeSpine(curve));
    const trackPoint = (side: number, point: Vec3) => {
        if (side !== 0 && side !== 1) return fitFailure('the contact track side is not supported');
        const track = tracks[side];
        const parameter = track.within(track.project(point), extent);
        const step = (extent[1] - extent[0]) * 1e-6;
        const before = Math.max(extent[0], parameter - step);
        const after = Math.min(extent[1], parameter + step);
        return { point: track.point(parameter), tangent: unit(sub(track.point(after), track.point(before))) };
    };
    return { surface, fitToleranceMm, trackPoint, trackCurves };
}

export function fitNativeBlend(inputs: NativeBlendInputs, options: { offsetPlaneFallback?: boolean } = {}) {
    if (!Number.isFinite(inputs.radius) || inputs.radius <= 0 || !Number.isFinite(inputs.tolerance) || inputs.tolerance <= 0 ||
        !inputs.boundary.length || inputs.boundary.length > 131_072) return fitFailure();
    const spine = new NativeSpine(inputs.spine);
    const extent = spine.extent(inputs.boundary.map(point => spine.project(point)));
    const widened = spine.widen(extent);
    const ranges = extent[0] === widened[0] && extent[1] === widened[1] ? [extent] : [widened, extent];
    let failure: unknown;
    for (const offsetPlanes of options.offsetPlaneFallback ? [false, true] : [false]) {
        for (const range of ranges) {
            try { return solveBlendOver(inputs, spine, range, offsetPlanes); }
            catch (error) { failure = error; }
        }
    }
    throw failure;
}