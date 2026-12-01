// Native carrier evaluation adapted from cadmpeg's brep/evaluation.rs; see NOTICE.
import nurbs from 'nurbs';
import type { PsCurve, PsPoint, PsSurface } from '../step/ParasolidToStepMapper.js';

export type Vec3 = [number, number, number];
export type Range = [number, number];
export class NativeGeometryError extends Error {}
export const add = (left: Vec3, right: Vec3): Vec3 => [left[0] + right[0], left[1] + right[1], left[2] + right[2]];
export const sub = (left: Vec3, right: Vec3): Vec3 => [left[0] - right[0], left[1] - right[1], left[2] - right[2]];
export const scale = (vector: Vec3, factor: number): Vec3 => [vector[0] * factor, vector[1] * factor, vector[2] * factor];
export const dot = (left: Vec3, right: Vec3): number => left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
export const cross = (left: Vec3, right: Vec3): Vec3 => [left[1] * right[2] - left[2] * right[1], left[2] * right[0] - left[0] * right[2], left[0] * right[1] - left[1] * right[0]];
export const norm = (vector: Vec3): number => Math.hypot(...vector);
export const fromPoint = (point: PsPoint): Vec3 => [point.x, point.y, point.z];
export const toPoint = (point: Vec3): PsPoint => ({ x: point[0], y: point[1], z: point[2] });
export function finite(values: number[]): Vec3 {
    if (values.length !== 3 || !values.every(Number.isFinite)) throw new NativeGeometryError('Native geometry evaluation left the finite range.');
    return [values[0], values[1], values[2]];
}
export function unit(vector: Vec3): Vec3 {
    const length = norm(vector);
    if (!Number.isFinite(length) || length <= 0) throw new NativeGeometryError('Native geometry has no unique finite direction.');
    return scale(vector, 1 / length);
}
export function expandedKnots(knots: number[], multiplicities: number[]): number[] {
    return knots.flatMap((knot, index) => Array<number>(multiplicities[index]).fill(knot));
}
export interface CurveEvaluation {
    point(parameter: number): Vec3;
    domain?: Range;
    periodic: boolean;
    knots: number[];
}

export function evaluateNativeCurve(curve: PsCurve): CurveEvaluation {
    const params = curve.params as { start: PsPoint; end: PsPoint; center: PsPoint; normal: PsPoint; refDirection: PsPoint;
        radius: number; majorRadius: number; minorRadius: number; degree: number; controlPoints: PsPoint[];
        weights?: number[]; knots: number[]; multiplicities: number[]; periodic?: boolean };
    if (curve.curveType === 'line') {
        const origin = fromPoint(params.start);
        const direction = sub(fromPoint(params.end), origin);
        return { point: parameter => finite(add(origin, scale(direction, parameter))), periodic: false, knots: [] };
    }
    if (curve.curveType === 'circle' || curve.curveType === 'ellipse') {
        const center = fromPoint(params.center);
        const reference = fromPoint(params.refDirection);
        const transverse = cross(fromPoint(params.normal), reference);
        const major = curve.curveType === 'circle' ? params.radius : params.majorRadius;
        const minor = curve.curveType === 'circle' ? params.radius : params.minorRadius;
        return { point: parameter => finite(add(center, add(scale(reference, major * Math.cos(parameter)), scale(transverse, minor * Math.sin(parameter))))),
            domain: [0, 2 * Math.PI], periodic: true, knots: [] };
    }
    if (curve.curveType === 'bspline') {
        const knots = expandedKnots(params.knots, params.multiplicities);
        const spline = nurbs({ points: params.controlPoints.map(fromPoint), weights: params.weights, degree: params.degree, knots: [knots], boundary: 'open', checkBounds: true });
        const domain: Range = [knots[params.degree], knots[params.controlPoints.length]];
        return { point: parameter => {
            const tolerance = Number.EPSILON * Math.max(1, Math.abs(domain[0]), Math.abs(domain[1])) * 16;
            const bounded = parameter >= domain[0] - tolerance && parameter <= domain[1] + tolerance ?
                Math.max(domain[0], Math.min(domain[1], parameter)) : parameter;
            return finite(spline.evaluate([], bounded));
        }, domain, periodic: params.periodic === true, knots: params.knots };
    }
    throw new NativeGeometryError(`Native curve evaluation for ${curve.curveType} is not supported yet.`);
}

export interface SurfaceFoot { point: Vec3; normal: Vec3; parameters?: Range }
export type SurfaceProjection = (point: Vec3, seed?: Range) => SurfaceFoot;

export function projectNativeSurface(surface: PsSurface): SurfaceProjection {
    if (surface.surfaceType === 'bspline') {
        const params = surface.params as { controlPoints: PsPoint[][]; weights?: number[][]; uDegree: number; vDegree: number;
            uKnots: number[]; vKnots: number[]; uMultiplicities: number[]; vMultiplicities: number[]; uPeriodic?: boolean; vPeriodic?: boolean };
        const spline = nurbs({ points: params.controlPoints.map(row => row.map(fromPoint)), weights: params.weights,
            degree: [params.uDegree, params.vDegree], knots: [expandedKnots(params.uKnots, params.uMultiplicities), expandedKnots(params.vKnots, params.vMultiplicities)],
            boundary: 'open', checkBounds: true });
        const homogeneous = params.weights && nurbs({
            points: params.controlPoints.map((row, first) => row.map((point, second) => {
                const weight = params.weights![first][second];
                return [...fromPoint(point).map(value => value * weight), weight];
            })),
            degree: [params.uDegree, params.vDegree], knots: [expandedKnots(params.uKnots, params.uMultiplicities), expandedKnots(params.vKnots, params.vMultiplicities)],
            boundary: 'open', checkBounds: true,
        });
        const derivative = (order: number[]) => {
            if (!homogeneous) return spline.evaluator(order);
            const evaluate = homogeneous.evaluator(order);
            return (_output: number[], ...parameters: number[]) => {
                const point = homogeneous.evaluate([], ...parameters);
                const tangent = evaluate([], ...parameters);
                return finite(tangent.slice(0, 3).map((value, index) => (value - point[index] / point[3] * tangent[3]) / point[3]));
            };
        };
        const partialU = derivative([1, 0]);
        const partialV = derivative([0, 1]);
        const clamp = (parameter: number, axis: number) => Math.max(spline.domain[axis][0], Math.min(spline.domain[axis][1], parameter));
        const periodic = [params.uPeriodic === true, params.vPeriodic === true];
        const bound = (parameter: number, axis: number) => {
            if (!periodic[axis]) return clamp(parameter, axis);
            const [low, high] = spline.domain[axis];
            const period = high - low;
            return low + ((parameter - low) % period + period) % period;
        };
        const candidates: Array<{ parameters: Range; point: Vec3 }> = [];
        for (let first = 0; first <= 8; first++) for (let second = 0; second <= 8; second++) {
            const parameters: Range = [spline.domain[0][0] + (spline.domain[0][1] - spline.domain[0][0]) * first / 8,
                spline.domain[1][0] + (spline.domain[1][1] - spline.domain[1][0]) * second / 8];
            candidates.push({ parameters, point: finite(spline.evaluate([], ...parameters)) });
        }
        return (point, seed) => {
            let parameters: Range = seed ? [bound(seed[0], 0), bound(seed[1], 1)] : [spline.domain[0][0], spline.domain[1][0]];
            let nearest = norm(sub(finite(spline.evaluate([], ...parameters)), point));
            for (const candidate of candidates) {
                const distance = norm(sub(candidate.point, point));
                if (distance < nearest) { nearest = distance; parameters = [...candidate.parameters]; }
            }
            for (let iteration = 0; iteration < 24; iteration++) {
                const contact = finite(spline.evaluate([], ...parameters));
                const residual = sub(contact, point);
                const distance = norm(residual);
                if (distance === 0) break;
                const first = finite(partialU([], ...parameters));
                const second = finite(partialV([], ...parameters));
                const firstSquared = dot(first, first);
                const secondSquared = dot(second, second);
                const mixed = dot(first, second);
                const determinant = firstSquared * secondSquared - mixed * mixed;
                if (!Number.isFinite(determinant) || determinant <= Number.EPSILON * firstSquared * secondSquared) break;
                const firstResidual = dot(first, residual);
                const secondResidual = dot(second, residual);
                let step = [(secondSquared * firstResidual - mixed * secondResidual) / determinant,
                    (firstSquared * secondResidual - mixed * firstResidual) / determinant];
                const intervals = parameters.map((parameter, axis) => {
                    const delta = Math.max((spline.domain[axis][1] - spline.domain[axis][0]) * 1e-5,
                        Math.max(1, Math.abs(parameter)) * Number.EPSILON * 16);
                    return [clamp(parameter - delta, axis), clamp(parameter + delta, axis)] as Range;
                });
                const difference = (derivative: typeof partialU, axis: number): Vec3 => {
                    const before: Range = [...parameters];
                    const after: Range = [...parameters];
                    [before[axis], after[axis]] = intervals[axis];
                    return scale(sub(finite(derivative([], ...after)), finite(derivative([], ...before))), 1 / (after[axis] - before[axis]));
                };
                const firstCurvature = firstSquared + dot(residual, difference(partialU, 0));
                const secondCurvature = secondSquared + dot(residual, difference(partialV, 1));
                const mixedCurvature = mixed + dot(residual, scale(add(difference(partialU, 1), difference(partialV, 0)), 0.5));
                const curvedDeterminant = firstCurvature * secondCurvature - mixedCurvature * mixedCurvature;
                if (firstCurvature > 0 && secondCurvature > 0 && Number.isFinite(curvedDeterminant) &&
                    curvedDeterminant > Number.EPSILON * firstCurvature * secondCurvature) {
                    step = [(secondCurvature * firstResidual - mixedCurvature * secondResidual) / curvedDeterminant,
                        (firstCurvature * secondResidual - mixedCurvature * firstResidual) / curvedDeterminant];
                }
                const active = [firstResidual, secondResidual].map((gradient, axis) => !periodic[axis] && (
                    (parameters[axis] === spline.domain[axis][0] && gradient > 0) ||
                    (parameters[axis] === spline.domain[axis][1] && gradient < 0)));
                if (active[0]) {
                    const other = secondCurvature > 0 && Number.isFinite(secondCurvature) ? secondCurvature : secondSquared;
                    step = active[1] ? [0, 0] : [0, secondResidual / other];
                } else if (active[1]) {
                    const diagonal = firstCurvature > 0 && Number.isFinite(firstCurvature) ? firstCurvature : firstSquared;
                    step = [firstResidual / diagonal, 0];
                }
                let accepted = false;
                for (let search = 0; search < 12; search++) {
                    const factor = 2 ** -search;
                    const candidate: Range = [bound(parameters[0] - factor * step[0], 0), bound(parameters[1] - factor * step[1], 1)];
                    if (norm(sub(finite(spline.evaluate([], ...candidate)), point)) < distance) {
                        parameters = candidate; accepted = true; break;
                    }
                }
                if (!accepted) break;
            }
            return { point: finite(spline.evaluate([], ...parameters)),
                normal: unit(cross(finite(partialU([], ...parameters)), finite(partialV([], ...parameters)))), parameters };
        };
    }
    const params = surface.params as { origin: PsPoint; normal: PsPoint; axis: PsPoint; refDirection: PsPoint;
        radius: number; majorRadius: number; minorRadius: number; halfAngle: number };
    const origin = fromPoint(params.origin);
    const axis = fromPoint(surface.surfaceType === 'plane' ? params.normal : params.axis);
    const reference = fromPoint(params.refDirection);
    return point => {
        const offset = sub(point, origin);
        const height = dot(offset, axis);
        const radial = sub(offset, scale(axis, height));
        const direction = norm(radial) > 0 ? unit(radial) : reference;
        let contact: Vec3;
        let normal: Vec3;
        switch (surface.surfaceType) {
            case 'plane': normal = axis; contact = sub(point, scale(axis, height)); break;
            case 'cylinder': normal = direction; contact = add(origin, add(scale(axis, height), scale(direction, params.radius))); break;
            case 'sphere': normal = norm(offset) > 0 ? unit(offset) : reference; contact = add(origin, scale(normal, params.radius)); break;
            case 'torus': {
                const center = add(origin, scale(direction, params.majorRadius));
                normal = norm(sub(point, center)) > 0 ? unit(sub(point, center)) : direction;
                contact = add(center, scale(normal, params.minorRadius));
                break;
            }
            case 'cone': {
                const slope = Math.tan(params.halfAngle);
                const along = (height + slope * (norm(radial) - params.radius)) / (1 + slope * slope);
                const radius = params.radius + along * slope;
                if (radius <= 0) throw new NativeGeometryError('Native cone projection reaches an unsupported apex branch.');
                normal = unit(sub(direction, scale(axis, slope)));
                contact = add(origin, add(scale(axis, along), scale(direction, radius)));
                break;
            }
            default: throw new NativeGeometryError(`Native support projection for ${surface.surfaceType} is not supported yet.`);
        }
        return { point: finite(contact), normal: finite(normal) };
    };
}