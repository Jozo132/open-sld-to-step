// Selected native geometry and topology mappings adapted from cadmpeg (Apache-2.0); see NOTICE.
import { Buffer } from 'node:buffer';
import type { PsCurve, PsModel, PsPoint, PsSurface } from '../step/ParasolidToStepMapper.js';
import { isShellTopologicallyClosed } from '../step/validateTopology.js';
import { NativeCursor, NativeNode, NativeReadError, readNativeRecords } from './ParasolidNativeReader.js';
import { refineNativeChart, reuseNativeClosedTrack, traceNativeIntersection } from './ParasolidNativeIntersection.js';
import { fitNativeBlend, NativeSpine, readNativeBlend } from './ParasolidNativeBlend.js';
import { fitNativeSurfaceCurve } from './ParasolidNativeSurfaceCurve.js';
import { add, cross, evaluateNativeCurve, fromPoint, scale, toPoint } from './ParasolidNativeEvaluation.js';
import type { Range, Vec3 } from './ParasolidNativeEvaluation.js';

const NULL_REAL = -31_415_800_000_000;

export function parseNativeTopology(bytes: Buffer): PsModel {
    const stream = readNativeRecords(bytes);
    if (stream.endOffset !== bytes.length) throw new NativeReadError('Native trailing sections are not supported yet', stream.endOffset);
    const nodes = stream.nodes;
    const model: PsModel = { bodies: [], shells: [], faces: [], loops: [], edges: [], vertices: [], curves: [], surfaces: [] };
    const fail = (node: NativeNode, message: string): never => {
        throw new NativeReadError(`Native node ${node.index}: ${message}`, node.offset);
    };
    const reference = (node: NativeNode, name: string): number => {
        const value = node.reference(name);
        return value ?? fail(node, `missing pointer field ${name}`);
    };
    const target = (node: NativeNode, name: string, kind?: number): NativeNode => {
        const found = nodes.get(reference(node, name));
        if (!found || (kind !== undefined && found.kind !== kind)) return fail(node, `unresolved ${name} reference`);
        return found;
    };
    const scalar = (node: NativeNode, name: string): number => {
        const value = node.scalar(name);
        if (value === undefined || !Number.isFinite(value) || value === -31415800000000) return fail(node, `unsupported ${name} value`);
        return value;
    };
    const sense = (node: NativeNode): boolean => {
        const value = scalar(node, 'sense');
        if (value !== 43 && value !== 45) return fail(node, 'orientation is not supported yet');
        return value === 43;
    };
    const vector = (node: NativeNode, name: string, scale = 1): PsPoint => {
        const value = node.vector(name);
        if (!value || value.some(component => !Number.isFinite(component) || component === -31415800000000)) {
            return fail(node, `unsupported ${name} vector`);
        }
        return { x: value[0] * scale, y: value[1] * scale, z: value[2] * scale };
    };
    const direction = (node: NativeNode, name: string): PsPoint => {
        const value = vector(node, name);
        const length = Math.hypot(value.x, value.y, value.z);
        if (Math.abs(length - 1) > 1e-6) return fail(node, `non-unit ${name} direction`);
        return value;
    };
    const radius = (node: NativeNode, name: string): number => {
        const value = scalar(node, name) * 1000;
        return Number.isFinite(value) && value > 0 ? value : fail(node, `non-positive or non-finite ${name}`);
    };
    const checkFrame = (node: NativeNode, axis: string): void => {
        const normal = direction(node, axis);
        const referenceAxis = direction(node, 'x_axis');
        if (Math.abs(normal.x * referenceAxis.x + normal.y * referenceAxis.y + normal.z * referenceAxis.z) > 1e-6) {
            fail(node, 'non-orthogonal native parameter frame');
        }
    };
    const chain = (owner: NativeNode, field: string, kind: number, next: string, circular = false): NativeNode[] => {
        const first = reference(owner, field);
        const result: NativeNode[] = [];
        const seen = new Set<number>();
        let current = first;
        while (current !== 1) {
            if (seen.has(current)) {
                if (circular && current === first) return result;
                return fail(owner, `${field} chain cycles away from its head`);
            }
            seen.add(current);
            const node = nodes.get(current);
            if (!node || node.kind !== kind) return fail(owner, `unresolved ${field} chain`);
            result.push(node);
            current = reference(node, next);
        }
        if (circular && result.length > 0) return fail(owner, `${field} cycle ends at null`);
        return result;
    };
    const checkGeometry = (node: NativeNode): void => {
        const owners = chain(node, 'geometric_owner', 141, 'next', true);
        for (const [index, owner] of owners.entries()) {
            if (reference(owner, 'shared_geometry') !== node.index ||
                reference(owner, 'previous') !== owners[(index + owners.length - 1) % owners.length].index) {
                fail(owner, 'shared geometry ownership disagrees with its carrier');
            }
            target(owner, 'owner');
        }
    };
    const readNurbs = (descriptor: NativeNode, surface: boolean, parameterSpace = false) => {
        const dimension = scalar(descriptor, 'vertex_dim');
        const rational = scalar(descriptor, 'rational');
        const validDimension = parameterSpace ? dimension === (rational === 1 ? 3 : 2) :
            dimension === 4 || (dimension === 3 && rational === 0);
        if (![0, 1].includes(rational) || !validDimension ||
            (surface && dimension === 4 && rational !== 1)) return fail(descriptor, 'unsupported spatial or parameter-space NURBS descriptor');
        const array = (source: NativeNode, name: string, type: 'f' | 'n'): number[] => {
            const field = source.fields.get(name);
            if (!field || field.type !== type || field.count > 400_000) return fail(source, 'unsupported NURBS array');
            return Array.from({ length: field.count }, (_, index) => type === 'f' ? field.bytes.readDoubleBE(index * 8) : field.bytes.readUInt16BE(index * 2));
        };
        const axes = (surface ? ['u_', 'v_'] : ['']).map(prefix => {
            const degree = scalar(descriptor, `${prefix}degree`);
            const count = scalar(descriptor, `n_${prefix}vertices`);
            const knotCount = scalar(descriptor, `n_${prefix}knots`);
            const periodic = scalar(descriptor, `${prefix}periodic`);
            if (degree < 1 || degree > 25 || count <= degree || count > 100_000 || knotCount < 2 || knotCount > 100_000 ||
                ![0, 1].includes(periodic)) return fail(descriptor, 'unsupported spatial NURBS descriptor');
            const storedMultiplicities = array(target(descriptor, `${prefix}knot_mult`, 127), 'mult', 'n');
            const knots = array(target(descriptor, `${prefix}knots`, 128), 'knots', 'f').slice(0, knotCount);
            const multiplicities = storedMultiplicities.slice(0, knotCount);
            if (knots.length !== knotCount || multiplicities.length !== knotCount ||
                !knots.every((value, index) => Number.isFinite(value) && value !== NULL_REAL && (index === 0 || value > knots[index - 1])) ||
                !multiplicities.every((value, index) => value > 0 && value <= (index === 0 || index === knotCount - 1 ? degree + 1 : degree)) ||
                storedMultiplicities.slice(knotCount).some(value => value !== 0) ||
                multiplicities.reduce((sum, value) => sum + value, 0) !== count + degree + 1) {
                return fail(descriptor, 'NURBS knot or control counts disagree');
            }
            return { degree, count, knots, multiplicities, periodic: periodic === 1 };
        });
        const count = axes.reduce((product, axis) => product * axis.count, 1);
        if (count > 100_000) return fail(descriptor, 'NURBS control count limit exceeded');
        const values = array(target(descriptor, 'bspline_vertices', 45), 'vertices', 'f');
        if (values.length !== count * dimension) return fail(descriptor, 'NURBS knot or control counts disagree');
        const controlPoints: PsPoint[] = [];
        const weights: number[] | undefined = (parameterSpace ? rational === 1 : dimension === 4) ? [] : undefined;
        for (let index = 0; index < count; index++) {
            const offset = index * dimension;
            const weight = weights ? values[offset + dimension - 1] : 1;
            if (!Number.isFinite(weight) || weight <= 0) return fail(descriptor, 'NURBS weight must be positive and finite');
            const coordinates = values.slice(offset, offset + (parameterSpace ? 2 : 3));
            if (coordinates.some(value => !Number.isFinite(value) || value === NULL_REAL)) return fail(descriptor, 'unsupported NURBS control point');
            const scaled = coordinates.map(value => value / weight * (parameterSpace ? 1 : 1000));
            if (!scaled.every(Number.isFinite)) return fail(descriptor, 'NURBS coordinate overflows millimetres');
            controlPoints.push({ x: scaled[0], y: scaled[1], z: scaled[2] ?? 0 });
            weights?.push(weight);
        }
        return { axes, controlPoints, weights };
    };
    const curves = new Map<number, PsCurve>();
    const surfaces = new Map<string, PsSurface>();
    const solvedBlends = new Map<number, Array<ReturnType<typeof fitNativeBlend>>>();
    let derivedSurfaceId = -1;
    const curveFor = (node: NativeNode, depth = 0): PsCurve => {
        if (depth > 16) return fail(node, 'native curve support nesting exceeds the limit');
        const existing = curves.get(node.index);
        if (existing) return existing;
        checkGeometry(node);
        sense(node);
        let curve: PsCurve;
        if (node.kind === 137) {
            if (!Number.isFinite(node.scalar('tolerance_to_original'))) return fail(node, 'unsupported surface-curve tolerance');
            const support = target(node, 'surface');
            const basis = surfaceFor(support, undefined, depth + 1);
            const frame = basis.params as { origin: PsPoint; normal: PsPoint; refDirection: PsPoint };
            const pcurve = target(node, 'b_curve', 134);
            checkGeometry(pcurve);
            sense(pcurve);
            const { axes: [axis], controlPoints, weights } = readNurbs(target(pcurve, 'nurbs', 136), false, true);
            if (support.kind !== 50) {
                curve = fitNativeSurfaceCurve(node.index, { id: pcurve.index, curveType: 'bspline', params: {
                    degree: axis.degree, controlPoints, weights, knots: axis.knots, multiplicities: axis.multiplicities, periodic: axis.periodic,
                } }, basis);
                curves.set(node.index, curve);
                model.curves.push(curve);
                return curve;
            }
            const origin = fromPoint(frame.origin);
            const reference = fromPoint(frame.refDirection);
            const transverse = cross(fromPoint(frame.normal), reference);
            const lifted = controlPoints.map(point => {
                const result = add(origin, add(scale(reference, point.x * 1000), scale(transverse, point.y * 1000)));
                if (!result.every(Number.isFinite)) return fail(node, 'surface-curve coordinate overflows millimetres');
                return toPoint(result);
            });
            curve = { id: node.index, curveType: 'bspline', params: { degree: axis.degree, controlPoints: lifted, weights,
                knots: axis.knots, multiplicities: axis.multiplicities, periodic: axis.periodic,
                source: 'native-planar-pcurve', supportSurface: basis.id } };
        } else if (node.kind === 133) {
            const basis = curveFor(target(node, 'basis_curve'), depth + 1);
            const evaluator = evaluateNativeCurve(basis);
            const parameters = [scalar(node, 'parm_1'), scalar(node, 'parm_2')];
            const points = [vector(node, 'point_1', 1000), vector(node, 'point_2', 1000)];
            for (let index = 0; index < 2; index++) {
                const parameter = parameters[index] * (basis.curveType === 'line' ? 1000 : 1);
                if (evaluator.domain && !evaluator.periodic && (parameter < evaluator.domain[0] || parameter > evaluator.domain[1])) {
                    return fail(node, 'trim parameter lies outside its native basis domain');
                }
                const point = evaluator.point(parameter);
                if (fromPoint(points[index]).some((value, lane) => Math.abs(value - point[lane]) > 1e-5)) {
                    return fail(node, 'stored trim endpoint disagrees with its native basis parameter');
                }
            }
            curve = { ...basis, id: node.index, params: { ...(basis.params as object), basisCurve: basis.id,
                nativeParameterRange: parameters, nativeBoundPoints: points, source: 'native-trimmed-curve' } };
        } else if (node.kind === 30) {
            const start = vector(node, 'pvec', 1000);
            const axis = direction(node, 'direction');
            curve = { id: node.index, curveType: 'line', params: {
                start, end: { x: start.x + axis.x, y: start.y + axis.y, z: start.z + axis.z },
            } };
        } else if (node.kind === 31 || node.kind === 32) {
            checkFrame(node, 'normal');
            const params = {
                center: vector(node, 'centre', 1000), normal: direction(node, 'normal'),
                refDirection: direction(node, 'x_axis'),
            };
            if (node.kind === 31) {
                curve = { id: node.index, curveType: 'circle', params: { ...params, radius: radius(node, 'radius') } };
            } else {
                if (scalar(node, 'minor_radius') > scalar(node, 'major_radius')) return fail(node, 'ellipse minor radius exceeds major radius');
                curve = { id: node.index, curveType: 'ellipse', params: {
                    ...params, majorRadius: radius(node, 'major_radius'), minorRadius: radius(node, 'minor_radius'),
                } };
            }
        } else if (node.kind === 38 && reference(node, 'chart') === 1) {
            const field = node.fields.get('surface');
            if (field?.type !== 'p' || field.count !== 2) return fail(node, 'unsupported chartless intersection supports');
            const cursor = new NativeCursor(field.bytes);
            const supports = [nodes.get(cursor.reference()), nodes.get(cursor.reference())];
            if (!supports.every((support): support is NativeNode => support !== undefined && [50, 51, 52, 53, 54].includes(support.kind))) {
                return fail(node, 'chartless intersection support types are not supported yet');
            }
            const endpoint = (name: string): PsPoint => {
                const limit = target(node, name, 41);
                const field = limit.fields.get('hvec');
                if (![76, 72, 84, 66].includes(scalar(limit, 'type')) || field?.type !== 'h' || field.count < 1 || field.count > 2) {
                    return fail(limit, 'unsupported chartless intersection limit');
                }
                const values = [0, 8, 16].map(offset => field.bytes.readDoubleBE(offset) * 1000);
                if (!values.every(Number.isFinite) || values.some(value => value === NULL_REAL * 1000)) return fail(limit, 'unsupported chartless endpoint');
                return { x: values[0], y: values[1], z: values[2] };
            };
            const traced = traceNativeIntersection(node.index, supports.map(support => surfaceFor(support, undefined, depth + 1)) as [PsSurface, PsSurface], endpoint('start'), endpoint('end'));
            if (!traced) return fail(node, 'chartless intersection could not be traced within tolerance');
            curve = traced;
        } else if (node.kind === 38) {
            const chart = target(node, 'chart', 40);
            const points = (source: NativeNode, minimum: number, maximum: number): PsPoint[] => {
                const field = source.fields.get('hvec');
                if (!field || field.type !== 'h' || field.count < minimum || field.count > maximum) return fail(source, 'unsupported intersection point count');
                return Array.from({ length: field.count }, (_, index) => {
                    const values = [0, 8, 16].map(offset => field.bytes.readDoubleBE(index * 24 + offset));
                    if (values.some(value => !Number.isFinite(value) || value === NULL_REAL)) return fail(source, 'non-finite intersection point');
                    return { x: values[0], y: values[1], z: values[2] };
                });
            };
            const controls = points(chart, 2, 4096);
            const parameterError = chart.fields.get('parameter_error');
            const chordalError = chart.scalar('chordal_error');
            const scale = scalar(chart, 'base_scale');
            if (scalar(chart, 'chart_count') !== controls.length || scale === 0 || !parameterError ||
                parameterError.type !== 'f' || parameterError.count !== 2 ||
                parameterError.bytes.readDoubleBE() !== NULL_REAL || parameterError.bytes.readDoubleBE(8) !== NULL_REAL ||
                chordalError === undefined || !Number.isFinite(chordalError) || (chordalError !== NULL_REAL && chordalError < 0)) {
                return fail(chart, 'unsupported intersection chart header');
            }
            const endpoint = (name: string): PsPoint => {
                const limit = target(node, name, 41);
                if (![76, 72, 84, 66].includes(scalar(limit, 'type'))) return fail(limit, 'unsupported intersection limit type');
                return points(limit, 1, 2)[0];
            };
            const parameters = [scalar(chart, 'base_parameter')];
            for (let index = 1; index < controls.length; index++) {
                const previous = controls[index - 1];
                const current = controls[index];
                const value = parameters[index - 1] + Math.hypot(current.x - previous.x, current.y - previous.y, current.z - previous.z) * scale;
                if (!Number.isFinite(value) || (scale > 0 ? value <= parameters[index - 1] : value >= parameters[index - 1])) {
                    return fail(chart, 'intersection chart parameters are not strictly monotone');
                }
                parameters.push(value);
            }
            controls[0] = endpoint('start');
            controls[controls.length - 1] = endpoint('end');
            if (scale < 0) {
                controls.reverse();
                parameters.reverse();
            }
            const controlPoints = controls.map(point => {
                const scaled = { x: point.x * 1000, y: point.y * 1000, z: point.z * 1000 };
                if (!Object.values(scaled).every(Number.isFinite)) return fail(chart, 'intersection coordinate overflows millimetres');
                return scaled;
            });
            const fitToleranceMm = chordalError === NULL_REAL ? undefined : chordalError * 1000;
            if (fitToleranceMm !== undefined && !Number.isFinite(fitToleranceMm)) return fail(chart, 'intersection chordal error overflows millimetres');
            curve = { id: node.index, curveType: 'bspline', params: {
                degree: 1, controlPoints, knots: parameters,
                multiplicities: parameters.map((_, index) => index === 0 || index === parameters.length - 1 ? 2 : 1),
                source: 'native-intersection-chart', fitToleranceMm,
            } };
        } else if (node.kind === 134) {
            const { axes: [axis], controlPoints, weights } = readNurbs(target(node, 'nurbs', 136), false);
            curve = { id: node.index, curveType: 'bspline', params: {
                degree: axis.degree, controlPoints, weights, knots: axis.knots, multiplicities: axis.multiplicities,
                periodic: axis.periodic, source: 'native-nurbs',
            } };
        } else {
            return fail(node, `curve type ${node.kind} is not supported yet`);
        }
        curves.set(node.index, curve);
        model.curves.push(curve);
        return curve;
    };
    const surfaceFor = (node: NativeNode, face?: NativeNode, depth = 0): PsSurface => {
        if (depth > 16) return fail(node, 'native support nesting exceeds the limit');
        if (![50, 51, 52, 53, 54, 56, 60, 67, 68, 124].includes(node.kind)) return fail(node, `surface type ${node.kind} is not supported yet`);
        const key = node.kind === 56 ? `${node.index}:${face?.index}` : String(node.index);
        const existing = surfaces.get(key);
        if (existing) return existing;
        checkGeometry(node);
        sense(node);
        if (node.kind === 67 || node.kind === 68) {
            const profile = curveFor(target(node, node.kind === 67 ? 'section' : 'profile'), depth + 1);
            const params: Record<string, unknown> = { profileCurve: profile.id, source: 'native-sweep' };
            if (node.kind === 67) params.direction = direction(node, 'sweep');
            else {
                params.origin = vector(node, 'base', 1000);
                params.axis = direction(node, 'axis');
                params.profileBounds = ['start', 'end'].map(name => {
                    const point = node.vector(name);
                    const parameter = node.scalar(`${name}_param`);
                    if (parameter === NULL_REAL && point?.every(value => value === NULL_REAL)) return undefined;
                    if (parameter === undefined || !Number.isFinite(parameter) || parameter === NULL_REAL ||
                        !point?.every(value => Number.isFinite(value) && value !== NULL_REAL)) return fail(node, 'unsupported revolution profile bound');
                    return parameter;
                });
            }
            const surface = { id: node.index, surfaceType: node.kind === 67 ? 'extrusion' : 'revolution', params };
            surfaces.set(key, surface);
            model.surfaces.push(surface);
            return surface;
        }
        if (node.kind === 60) {
            const support = target(node, 'surface');
            const distance = scalar(node, 'offset') * 1000;
            const status = scalar(node, 'check');
            const flag = scalar(node, 'true_offset');
            const transferable = status === 86 ? distance !== 0 : status === 85 && sense(node) && sense(support) && Math.abs(distance) > 1e-5;
            if (!transferable || ![0, 1].includes(flag) || !Number.isFinite(node.scalar('scale')) || !Number.isFinite(distance)) {
                return fail(node, 'offset status or distance is not supported yet');
            }
            const basis = surfaceFor(support, face, depth + 1);
            const surface = { id: node.index, surfaceType: 'offset', params: { basisSurface: basis.id, distance, source: 'native-offset' } };
            surfaces.set(key, surface);
            model.surfaces.push(surface);
            return surface;
        }
        if (node.kind === 56) {
            if (!face) return fail(node, 'a procedural blend needs its native face bounds');
            const blend = readNativeBlend(node);
            if (blend.kind !== 'rolling-ball') return fail(node, 'a support pair is not a standalone surface');
            const boundary: Vec3[] = [];
            const vertices: Vec3[] = [];
            const sampled = new Set<number>();
            const position = (fin: NativeNode): Vec3 => fromPoint(vector(target(target(fin, 'vertex', 18), 'point', 29), 'pvec', 1000));
            for (const loop of chain(face, 'loop', 15, 'next')) for (const fin of chain(loop, 'halfedge', 17, 'forward', true)) {
                if (reference(fin, 'vertex') !== 1) vertices.push(position(fin));
                if (reference(fin, 'edge') === 1 || sampled.has(reference(fin, 'edge'))) continue;
                const edge = target(fin, 'edge', 16);
                sampled.add(edge.index);
                const curveNode = target(edge, 'curve');
                const spine = new NativeSpine(curveFor(curveNode));
                const canonical = target(edge, 'halfedge', 17);
                const other = target(canonical, 'other', 17);
                let range: Range;
                if (reference(canonical, 'vertex') === 1 && reference(other, 'vertex') === 1) {
                    if (!spine.periodic || !spine.evaluator.domain) return fail(edge, 'blend boundary has no bounded curve range');
                    range = spine.evaluator.domain;
                } else {
                    let start = spine.project(position(other));
                    let end = spine.project(position(canonical));
                    if (spine.periodic && spine.evaluator.domain) {
                        if (sense(canonical) !== sense(curveNode)) [start, end] = [end, start];
                        const period = spine.evaluator.domain[1] - spine.evaluator.domain[0];
                        end = start + ((end - start) % period + period) % period;
                        if (end === start) end += period;
                    }
                    range = [start, end];
                }
                if (boundary.length + 33 > 131_072) return fail(face, 'blend boundary sample limit exceeded');
                for (let index = 0; index <= 32; index++) boundary.push(spine.point(range[0] + (range[1] - range[0]) * index / 32));
            }
            const supports = blend.supports.map(reference => {
                const support = nodes.get(reference);
                return support ? surfaceFor(support, face, depth + 1) : fail(node, 'unresolved blend support');
            }) as [PsSurface, PsSurface];
            try {
                const fitted = fitNativeBlend({ spine: curveFor(target(node, 'spine')), supports, radius: Math.abs(blend.signedRadius), boundary, vertices, tolerance: 1e-6 }, { offsetPlaneFallback: true });
                const surface = { ...fitted.surface, id: derivedSurfaceId--, params: { ...(fitted.surface.params as object), sourceCarrierId: node.index } };
                const solutions = solvedBlends.get(node.index) ?? [];
                solutions.push({ ...fitted, surface });
                solvedBlends.set(node.index, solutions);
                surfaces.set(key, surface);
                model.surfaces.push(surface);
                return surface;
            } catch (error) {
                return fail(node, error instanceof Error ? error.message : 'rolling-ball surface could not be reconstructed');
            }
        }
        if (node.kind === 124) {
            const { axes: [u, v], controlPoints, weights } = readNurbs(target(node, 'nurbs', 126), true);
            const surface = { id: node.index, surfaceType: 'bspline', params: {
                uDegree: u.degree, vDegree: v.degree, uKnots: u.knots, vKnots: v.knots,
                uMultiplicities: u.multiplicities, vMultiplicities: v.multiplicities, uPeriodic: u.periodic, vPeriodic: v.periodic,
                controlPoints: Array.from({ length: u.count }, (_, index) => controlPoints.slice(index * v.count, (index + 1) * v.count)),
                weights: weights && Array.from({ length: u.count }, (_, index) => weights.slice(index * v.count, (index + 1) * v.count)),
                source: 'native-nurbs',
            } };
            surfaces.set(key, surface);
            model.surfaces.push(surface);
            return surface;
        }
        const params: Record<string, unknown> = { refDirection: direction(node, 'x_axis') };
        let surfaceType: string;
        if (node.kind === 50) {
            checkFrame(node, 'normal');
            surfaceType = 'plane';
            Object.assign(params, { origin: vector(node, 'pvec', 1000), normal: direction(node, 'normal') });
        } else if (node.kind === 51 || node.kind === 52) {
            checkFrame(node, 'axis');
            surfaceType = node.kind === 51 ? 'cylinder' : 'cone';
            const referenceRadius = node.kind === 52 ? scalar(node, 'radius') * 1000 : radius(node, 'radius');
            if (!Number.isFinite(referenceRadius) || referenceRadius < 0) return fail(node, 'unsupported cone reference radius');
            Object.assign(params, { origin: vector(node, 'pvec', 1000), axis: direction(node, 'axis'), radius: referenceRadius });
            if (node.kind === 52) {
                const sine = scalar(node, 'sin_half_angle');
                const cosine = scalar(node, 'cos_half_angle');
                if (sine === 0 || cosine <= 0 || Math.abs(Math.hypot(sine, cosine) - 1) > 1e-6) {
                    return fail(node, 'degenerate cone is not supported yet');
                }
                params.halfAngle = Math.atan2(sine, cosine);
            }
        } else if (node.kind === 53 || node.kind === 54) {
            checkFrame(node, 'axis');
            surfaceType = node.kind === 53 ? 'sphere' : 'torus';
            Object.assign(params, { origin: vector(node, 'centre', 1000), axis: direction(node, 'axis') });
            if (node.kind === 53) params.radius = radius(node, 'radius');
            else Object.assign(params, { majorRadius: radius(node, 'major_radius'), minorRadius: radius(node, 'minor_radius') });
        } else {
            return fail(node, `surface type ${node.kind} is not supported yet`);
        }
        const surface = { id: node.index, surfaceType, params };
        surfaces.set(key, surface);
        model.surfaces.push(surface);
        return surface;
    };
    const vertices = new Set<number>();
    const vertexFor = (node: NativeNode): number => {
        if (!vertices.has(node.index)) {
            const point = target(node, 'point', 29);
            model.vertices.push({ id: node.index, position: vector(point, 'pvec', 1000) });
            vertices.add(node.index);
        }
        return node.index;
    };
    const edges = new Map<number, { canonical: number; other: number }>();
    const edgeFor = (fin: NativeNode): { id: number; forward: boolean } => {
        const edge = target(fin, 'edge', 16);
        let pair = edges.get(edge.index);
        if (!pair) {
            const canonical = target(edge, 'halfedge', 17);
            const other = target(canonical, 'other', 17);
            if (reference(other, 'other') !== canonical.index || reference(other, 'edge') !== edge.index ||
                reference(canonical, 'edge') !== edge.index || sense(canonical) === sense(other)) {
                return fail(edge, 'inconsistent paired fin references');
            }
            const curveNode = target(edge, 'curve');
            const curve = curveFor(curveNode);
            for (const use of [canonical, other]) {
                const finCurve = reference(use, 'curve');
                if (finCurve !== 1 && finCurve !== curveNode.index) return fail(use, 'fin-specific curve trims are not supported yet');
            }
            const startReference = reference(canonical, 'vertex');
            const endReference = reference(other, 'vertex');
            const bounds = (curve.params as { nativeBoundPoints?: PsPoint[] }).nativeBoundPoints;
            if (bounds) {
                const close = (first: PsPoint, second: PsPoint) => Math.max(Math.abs(first.x - second.x), Math.abs(first.y - second.y), Math.abs(first.z - second.z)) <= 1e-5;
                if (startReference === 1 && endReference === 1) {
                    if (!close(bounds[0], bounds[1])) return fail(edge, 'an open bounded curve cannot form a vertexless ring');
                } else {
                    const first = vector(target(target(canonical, 'vertex', 18), 'point', 29), 'pvec', 1000);
                    const second = vector(target(target(other, 'vertex', 18), 'point', 29), 'pvec', 1000);
                    if (!((close(first, bounds[0]) && close(second, bounds[1])) || (close(first, bounds[1]) && close(second, bounds[0])))) {
                        return fail(edge, 'edge vertices disagree with the native bounded curve');
                    }
                }
            }
            let startVertex: number;
            let endVertex: number;
            if (startReference === 1 && endReference === 1) {
                if (reference(canonical, 'forward') !== canonical.index ||
                    reference(other, 'forward') !== other.index) return fail(edge, 'vertexless non-ring trim is not supported yet');
                const params = curve.params as { center: PsPoint; refDirection: PsPoint; radius: number; majorRadius: number;
                    degree: number; controlPoints?: PsPoint[]; multiplicities?: number[] };
                let position: PsPoint;
                if (curve.curveType === 'circle' || curve.curveType === 'ellipse') {
                    const anchorRadius = curve.curveType === 'ellipse' ? params.majorRadius : params.radius;
                    position = {
                        x: params.center.x + anchorRadius * params.refDirection.x,
                        y: params.center.y + anchorRadius * params.refDirection.y,
                        z: params.center.z + anchorRadius * params.refDirection.z,
                    };
                } else {
                    const first = params.controlPoints?.[0];
                    const last = params.controlPoints?.[params.controlPoints.length - 1];
                    if (curve.curveType !== 'bspline' || !first || !last || first.x !== last.x || first.y !== last.y || first.z !== last.z ||
                        params.multiplicities?.[0] !== params.degree + 1 ||
                        params.multiplicities?.[params.multiplicities.length - 1] !== params.degree + 1) {
                        return fail(edge, 'vertexless non-clamped or open spline trim is not supported yet');
                    }
                    position = first;
                }
                startVertex = endVertex = -edge.index;
                model.vertices.push({ id: startVertex, position });
            } else {
                startVertex = vertexFor(target(other, 'vertex', 18));
                endVertex = vertexFor(target(canonical, 'vertex', 18));
            }
            model.edges.push({ id: edge.index, startVertex, endVertex, curve: curve.id, sense: sense(canonical) === sense(curveNode) });
            pair = { canonical: canonical.index, other: other.index };
            edges.set(edge.index, pair);
        }
        if (fin.index !== pair.canonical && fin.index !== pair.other) return fail(fin, 'edge has an unexpected third fin');
        return { id: edge.index, forward: fin.index === pair.canonical };
    };

    const worlds = [...nodes.values()].filter(node => node.kind === 101);
    if (worlds.length !== 1) throw new NativeReadError('Native partition must have one WORLD node', stream.bodyOffset);
    const world = worlds[0];
    if (reference(world, 'assembly') !== 1) return fail(world, 'native assemblies are not supported yet');
    const usedFaces = new Set<number>();
    const usedLoops = new Set<number>();
    const usedFins = new Set<number>();
    const usedShells = new Set<number>();
    for (const body of chain(world, 'body', 12, 'next')) {
        if (reference(body, 'owner') !== world.index) return fail(body, 'body ownership disagrees with WORLD');
        const bodyShells = chain(body, 'shell', 13, 'next');
        if (bodyShells.length === 0) return fail(body, 'native body has no supported shells');
        const shellIds: number[] = [];
        for (const shell of bodyShells) {
            if (usedShells.has(shell.index) || reference(shell, 'body') !== body.index) return fail(shell, 'shell ownership disagrees with BODY');
            usedShells.add(shell.index);
            const faceIds: number[] = [];
            for (const face of chain(shell, 'face', 14, 'next')) {
                if (usedFaces.has(face.index) || reference(face, 'shell') !== shell.index) return fail(face, 'face ownership disagrees with SHELL');
                usedFaces.add(face.index);
                const surfaceNode = target(face, 'surface');
                const surface = surfaceFor(surfaceNode, face);
                const loopIds: number[] = [];
                for (const loop of chain(face, 'loop', 15, 'next')) {
                    if (usedLoops.has(loop.index) || reference(loop, 'face') !== face.index) return fail(loop, 'loop ownership disagrees with FACE');
                    usedLoops.add(loop.index);
                    const fins = chain(loop, 'halfedge', 17, 'forward', true);
                    if (fins.length === 0) return fail(loop, 'natural boundaries are not supported yet');
                    if (fins.length === 1 && scalar(fins[0], 'sense') === 63) {
                        const fin = fins[0];
                        if (usedFins.has(fin.index) || reference(fin, 'loop') !== loop.index ||
                            reference(fin, 'backward') !== fin.index || reference(fin, 'other') !== 1 || reference(fin, 'edge') !== 1) {
                            return fail(fin, 'inconsistent vertex-loop fin');
                        }
                        usedFins.add(fin.index);
                        model.loops.push({ id: loop.index, vertex: vertexFor(target(fin, 'vertex', 18)), edges: [], senses: [] });
                        loopIds.push(loop.index);
                        continue;
                    }
                    const mapped = fins.map((fin, index) => {
                        if (usedFins.has(fin.index) || reference(fin, 'loop') !== loop.index ||
                            reference(fin, 'backward') !== fins[(index + fins.length - 1) % fins.length].index) {
                            return fail(fin, 'inconsistent loop cycle');
                        }
                        usedFins.add(fin.index);
                        if (reference(fin, 'edge') === 1) return fail(fin, 'edge fin has no edge');
                        return edgeFor(fin);
                    });
                    model.loops.push({ id: loop.index, edges: mapped.map(edge => edge.id), senses: mapped.map(edge => edge.forward) });
                    loopIds.push(loop.index);
                }
                if (loopIds.length === 0) return fail(face, 'untrimmed faces are not supported yet');
                model.faces.push({ id: face.index, surface: surface.id, outerLoop: loopIds[0], innerLoops: loopIds.slice(1),
                    sense: sense(face) === sense(surfaceNode), unclassifiedBounds: true });
                faceIds.push(face.index);
            }
            const region = target(shell, 'region', 19);
            if (reference(region, 'body') !== body.index) return fail(region, 'region ownership disagrees with BODY');
            const closed = scalar(body, 'body_type') === 1 && scalar(region, 'type') === 83;
            const mappedShell = { id: shell.index, faces: faceIds, closed };
            model.shells.push(mappedShell);
            if (!isShellTopologicallyClosed(model, mappedShell)) return fail(shell, 'trim chains do not form a connected closed shell');
            shellIds.push(shell.index);
        }
        model.bodies.push({ id: body.index, shells: shellIds });
    }
    if (model.bodies.length === 0) return fail(world, 'no supported native bodies');
    const blendSpines = new Set([...nodes.values()].filter(node => node.kind === 56).map(node => node.reference('spine')));
    const refinementSupport = (id: number): { surface: PsSurface; trackCurve?: PsCurve; trackPoint?: (point: Vec3) => { point: Vec3; tangent: Vec3 } } | undefined => {
        const node = nodes.get(id);
        if (!node) return undefined;
        if ([50, 51, 52, 53, 54, 124].includes(node.kind)) return { surface: surfaceFor(node) };
        if (node.kind === 59) {
            const side = scalar(node, 'boundary');
            if (![0, 1].includes(side)) return undefined;
            sense(node);
            const solutions = solvedBlends.get(reference(node, 'blend'));
            if (solutions?.length !== 1) return undefined;
            const solution = solutions[0];
            return { surface: solution.surface, trackCurve: solution.trackCurves[1 - side], trackPoint: point => solution.trackPoint(1 - side, point) };
        }
        const candidates = model.surfaces.filter(surface => (surface.params as { sourceCarrierId?: number }).sourceCarrierId === id);
        return candidates.length === 1 ? { surface: candidates[0] } : undefined;
    };
    for (const curve of model.curves) {
        const source = nodes.get(curve.id);
        const field = source?.fields.get('surface');
        if (source?.kind !== 38 || blendSpines.has(source.index) || field?.type !== 'p' || field.count !== 2) continue;
        const cursor = new NativeCursor(field.bytes);
        const supports = [refinementSupport(cursor.reference()), refinementSupport(cursor.reference())];
        if (!supports[0] || !supports[1]) continue;
        const track = supports[0].trackCurve ?? supports[1].trackCurve;
        const uses = model.edges.filter(edge => edge.curve === curve.id);
        const wholeRing = uses.length > 0 && uses.every(edge => edge.startVertex < 0 && edge.startVertex === edge.endVertex) &&
            !model.curves.some(candidate => (candidate.params as { basisCurve?: number }).basisCurve === curve.id) &&
            !model.surfaces.some(surface => (surface.params as { profileCurve?: number }).profileCurve === curve.id);
        const refined = (track && wholeRing ? reuseNativeClosedTrack(curve, track) : undefined) ?? refineNativeChart(curve, [supports[0].surface, supports[1].surface],
            { trackPoint: supports[0].trackPoint ?? supports[1].trackPoint });
        if (!refined) continue;
        curve.params = refined.params;
        for (const edge of model.edges) if (edge.curve === curve.id && edge.startVertex < 0 && edge.startVertex === edge.endVertex) {
            const anchor = model.vertices.find(vertex => vertex.id === edge.startVertex);
            if (anchor) anchor.position = { ...(curve.params as { controlPoints: PsPoint[] }).controlPoints[0] };
        }
    }
    for (const node of nodes.values()) {
        if ((node.kind === 14 && !usedFaces.has(node.index)) || (node.kind === 15 && !usedLoops.has(node.index)) ||
            (node.kind === 17 && !usedFins.has(node.index))) return fail(node, 'unowned native topology is not supported yet');
    }
    return model;
}