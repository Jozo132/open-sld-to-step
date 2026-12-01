// Adapted from cadmpeg's brep/sp_curve.rs, evaluation.rs and fit.rs; see NOTICE.
import nurbs from 'nurbs';
import type { PsCurve, PsPoint, PsSurface } from '../step/ParasolidToStepMapper.js';
import { add, cross, evaluateNativeCurve, expandedKnots, finite, fromPoint, NativeGeometryError, norm, scale, sub, toPoint } from './ParasolidNativeEvaluation.js';
import type { Range, Vec3 } from './ParasolidNativeEvaluation.js';

const TOLERANCE = 1e-5;
const SAMPLES = [0.5, 0.25, 0.75, 0.118, 0.382, 0.618, 0.882];
type Span = { range: Range; ends: [Vec3, Vec3]; derivatives: [Vec3, Vec3] };
const refuse = (): never => { throw new NativeGeometryError('Native surface-curve fitting is not supported within the bounded fit tolerance.'); };

function nativeSurfacePoint(surface: PsSurface): (parameters: Range) => Vec3 {
    if (surface.surfaceType === 'bspline') {
        const params = surface.params as { controlPoints: PsPoint[][]; weights?: number[][]; uDegree: number; vDegree: number;
            uKnots: number[]; vKnots: number[]; uMultiplicities: number[]; vMultiplicities: number[]; uPeriodic?: boolean; vPeriodic?: boolean };
        const spline = nurbs({ points: params.controlPoints.map(row => row.map(fromPoint)), weights: params.weights,
            degree: [params.uDegree, params.vDegree], knots: [expandedKnots(params.uKnots, params.uMultiplicities), expandedKnots(params.vKnots, params.vMultiplicities)],
            boundary: 'open', checkBounds: true });
        return parameters => {
            const bounded = parameters.map((value, axis) => {
                const [low, high] = spline.domain[axis];
                if ([params.uPeriodic, params.vPeriodic][axis]) return low + ((value - low) % (high - low) + high - low) % (high - low);
                const roundoff = Number.EPSILON * Math.max(1, Math.abs(low), Math.abs(high)) * 16;
                if (value < low - roundoff || value > high + roundoff) return refuse();
                return Math.max(low, Math.min(high, value));
            });
            return finite(spline.evaluate([], ...bounded));
        };
    }
    if (!['plane', 'cylinder', 'cone', 'sphere', 'torus'].includes(surface.surfaceType)) return refuse();
    const params = surface.params as { origin: PsPoint; normal: PsPoint; axis: PsPoint; refDirection: PsPoint;
        radius: number; halfAngle: number; majorRadius: number; minorRadius: number };
    const origin = fromPoint(params.origin);
    const axis = fromPoint(surface.surfaceType === 'plane' ? params.normal : params.axis);
    const reference = fromPoint(params.refDirection);
    const transverse = cross(axis, reference);
    return ([first, second]) => {
        if (surface.surfaceType === 'plane') return finite(add(origin, add(scale(reference, first * 1000), scale(transverse, second * 1000))));
        const angle = first % (2 * Math.PI);
        const otherAngle = second % (2 * Math.PI);
        const radial = add(scale(reference, Math.cos(angle)), scale(transverse, Math.sin(angle)));
        let radius: number;
        let height: number;
        if (surface.surfaceType === 'sphere') {
            radius = params.radius * Math.cos(otherAngle);
            height = params.radius * Math.sin(otherAngle);
        } else if (surface.surfaceType === 'torus') {
            radius = params.majorRadius + params.minorRadius * Math.cos(otherAngle);
            height = params.minorRadius * Math.sin(otherAngle);
        } else {
            height = second * 1000;
            radius = params.radius + (surface.surfaceType === 'cone' ? height * Math.tan(params.halfAngle) : 0);
            if (radius < 0) return refuse();
        }
        return finite(add(origin, add(scale(radial, radius), scale(axis, height))));
    };
}

export function fitNativeSurfaceCurve(id: number, pcurve: PsCurve, support: PsSurface): PsCurve {
    const evaluate = evaluateNativeCurve(pcurve);
    const range = evaluate.domain;
    if (!range || !(range[1] > range[0])) return refuse();
    const surfacePoint = nativeSurfacePoint(support);
    const uv = (parameter: number): Range => {
        const point = evaluate.point(Math.max(range[0], Math.min(range[1], parameter)));
        return [point[0], point[1]];
    };
    const point = (parameter: number) => surfacePoint(uv(parameter));
    const supportAxes = support.surfaceType === 'bspline' ? (() => {
        const params = support.params as { uKnots: number[]; vKnots: number[]; uMultiplicities: number[]; vMultiplicities: number[];
            uDegree: number; vDegree: number; uPeriodic?: boolean; vPeriodic?: boolean };
        return [params.uKnots, params.vKnots].map((knots, axis) => {
            const expanded = expandedKnots(knots, [params.uMultiplicities, params.vMultiplicities][axis]);
            const degree = [params.uDegree, params.vDegree][axis];
            return { knots, period: [params.uPeriodic, params.vPeriodic][axis] ? expanded[expanded.length - degree - 1] - expanded[degree] : undefined };
        });
    })() : [];
    const resolved = (low: number, high: number): boolean => {
        const samples = [low, (low + high) / 2, high].map(uv);
        if (support.surfaceType !== 'bspline') {
            const angular = support.surfaceType === 'sphere' || support.surfaceType === 'torus' ? [0, 1] :
                support.surfaceType === 'cylinder' || support.surfaceType === 'cone' ? [0] : [];
            return angular.every(axis => Math.max(...samples.map(sample => sample[axis])) - Math.min(...samples.map(sample => sample[axis])) <= Math.PI / 2);
        }
        return supportAxes.every(({ knots, period }, axis) => {
            if (period !== undefined && Math.max(...samples.map(sample => sample[axis])) - Math.min(...samples.map(sample => sample[axis])) > period / 4) return false;
            const pieces = samples.map(sample => {
                let low = 0;
                let high = knots.length;
                while (low < high) {
                    const middle = Math.floor((low + high) / 2);
                    if (knots[middle] <= sample[axis]) low = middle + 1;
                    else high = middle;
                }
                return low;
            });
            return Math.max(...pieces) - Math.min(...pieces) <= 1;
        });
    };
    const span = (low: number, high: number): Span => {
        const derivative = (at: number, step: number): Vec3 => {
            let sum: Vec3 = [0, 0, 0];
            for (const [steps, weight] of [[0, -25], [1, 48], [2, -36], [3, 16], [4, -3]]) {
                sum = add(sum, scale(point(at + step * steps), weight));
            }
            return finite(scale(sum, 1 / (12 * step)));
        };
        const step = (high - low) * 1e-3;
        return { range: [low, high], ends: [point(low), point(high)], derivatives: [derivative(low, step), derivative(high, -step)] };
    };
    const inner = (piece: Span): [Vec3, Vec3] => {
        const third = (piece.range[1] - piece.range[0]) / 3;
        return [add(piece.ends[0], scale(piece.derivatives[0], third)), add(piece.ends[1], scale(piece.derivatives[1], -third))];
    };
    const least = (range[1] - range[0]) * 1e-9;
    const breaks = [range[0]];
    for (const parameter of [...evaluate.knots].sort((first, second) => first - second)) {
        if (parameter > breaks[breaks.length - 1] + least && parameter < range[1] - least) breaks.push(parameter);
    }
    breaks.push(range[1]);
    if (breaks.length > 4097) return refuse();
    const pending: Span[] = [];
    for (let index = breaks.length - 1; index > 0; index--) pending.push(span(breaks[index - 1], breaks[index]));
    const spans: Span[] = [];
    let sampledDeviationMm = 0;
    while (pending.length) {
        const current = pending.pop()!;
        const [first, second] = inner(current);
        let departure = 0;
        for (const fraction of SAMPLES) {
            const rest = 1 - fraction;
            const weights = [rest ** 3, 3 * rest ** 2 * fraction, 3 * rest * fraction ** 2, fraction ** 3];
            const fitted = [current.ends[0], first, second, current.ends[1]].reduce<Vec3>((sum, pole, index) => add(sum, scale(pole, weights[index])), [0, 0, 0]);
            departure = Math.max(departure, norm(sub(fitted, point(current.range[0] + (current.range[1] - current.range[0]) * fraction))));
        }
        if (departure <= TOLERANCE * 0.25 && resolved(...current.range)) {
            spans.push(current);
            sampledDeviationMm = Math.max(sampledDeviationMm, departure);
        } else {
            const middle = (current.range[0] + current.range[1]) / 2;
            if (spans.length + pending.length + 2 > 4096 || middle - current.range[0] <= least || middle >= current.range[1]) return refuse();
            pending.push(span(middle, current.range[1]), span(current.range[0], middle));
        }
    }
    const smooth = (first: Span, second: Span) => norm(sub(first.derivatives[1], second.derivatives[0])) *
        Math.max(first.range[1] - first.range[0], second.range[1] - second.range[0]) / 6 <= 1e-7;
    const controls: Vec3[] = [spans[0].ends[0]];
    const knots = [range[0]];
    const multiplicities = [4];
    for (let index = 0; index < spans.length; index++) {
        const current = spans[index];
        const previous = spans[index - 1];
        const next = spans[index + 1];
        let [first, second] = inner(current);
        const third = (current.range[1] - current.range[0]) / 3;
        if (previous && smooth(previous, current)) first = add(current.ends[0], scale(add(previous.derivatives[1], current.derivatives[0]), third / 2));
        const shared = next && smooth(current, next);
        if (shared) second = add(current.ends[1], scale(add(current.derivatives[1], next.derivatives[0]), -third / 2));
        controls.push(first, second);
        if (!shared) controls.push(current.ends[1]);
        knots.push(current.range[1]);
        multiplicities.push(next ? shared ? 2 : 3 : 4);
    }
    return { id, curveType: 'bspline', params: { degree: 3, knots, multiplicities, controlPoints: controls.map(toPoint), periodic: false,
        source: 'native-surface-pcurve', supportSurface: support.id, fitToleranceMm: TOLERANCE, sampledDeviationMm } };
}