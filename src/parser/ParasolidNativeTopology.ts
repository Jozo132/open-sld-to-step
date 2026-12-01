import { Buffer } from 'node:buffer';
import type { PsCurve, PsModel, PsPoint, PsSurface } from '../step/ParasolidToStepMapper.js';
import { isShellTopologicallyClosed } from '../step/validateTopology.js';
import { NativeNode, NativeReadError, readNativeRecords } from './ParasolidNativeReader.js';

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
        return value > 0 ? value : fail(node, `non-positive ${name}`);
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
    const curves = new Map<number, PsCurve>();
    const surfaces = new Map<number, PsSurface>();
    const curveFor = (node: NativeNode): PsCurve => {
        const existing = curves.get(node.index);
        if (existing) return existing;
        checkGeometry(node);
        sense(node);
        let curve: PsCurve;
        if (node.kind === 30) {
            const start = vector(node, 'pvec', 1000);
            const axis = direction(node, 'direction');
            curve = { id: node.index, curveType: 'line', params: {
                start, end: { x: start.x + axis.x, y: start.y + axis.y, z: start.z + axis.z },
            } };
        } else if (node.kind === 31) {
            checkFrame(node, 'normal');
            curve = { id: node.index, curveType: 'circle', params: {
                center: vector(node, 'centre', 1000), normal: direction(node, 'normal'),
                refDirection: direction(node, 'x_axis'), radius: radius(node, 'radius'),
            } };
        } else {
            return fail(node, `curve type ${node.kind} is not supported yet`);
        }
        curves.set(node.index, curve);
        model.curves.push(curve);
        return curve;
    };
    const surfaceFor = (node: NativeNode): PsSurface => {
        const existing = surfaces.get(node.index);
        if (existing) return existing;
        checkGeometry(node);
        sense(node);
        const params: Record<string, unknown> = { refDirection: direction(node, 'x_axis') };
        let surfaceType: string;
        if (node.kind === 50) {
            checkFrame(node, 'normal');
            surfaceType = 'plane';
            Object.assign(params, { origin: vector(node, 'pvec', 1000), normal: direction(node, 'normal') });
        } else if (node.kind === 51 || node.kind === 52) {
            checkFrame(node, 'axis');
            surfaceType = node.kind === 51 ? 'cylinder' : 'cone';
            Object.assign(params, { origin: vector(node, 'pvec', 1000), axis: direction(node, 'axis'), radius: radius(node, 'radius') });
            if (node.kind === 52) {
                const sine = scalar(node, 'sin_half_angle');
                const cosine = scalar(node, 'cos_half_angle');
                if (sine <= 0 || cosine <= 0 || Math.abs(Math.hypot(sine, cosine) - 1) > 1e-6) {
                    return fail(node, 'signed or degenerate cone is not supported yet');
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
        surfaces.set(node.index, surface);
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
            let startVertex: number;
            let endVertex: number;
            if (startReference === 1 && endReference === 1) {
                if (curve.curveType !== 'circle' || reference(canonical, 'forward') !== canonical.index ||
                    reference(other, 'forward') !== other.index) return fail(edge, 'vertexless non-ring trim is not supported yet');
                const params = curve.params as { center: PsPoint; refDirection: PsPoint; radius: number };
                startVertex = endVertex = -edge.index;
                model.vertices.push({ id: startVertex, position: {
                    x: params.center.x + params.radius * params.refDirection.x,
                    y: params.center.y + params.radius * params.refDirection.y,
                    z: params.center.z + params.radius * params.refDirection.z,
                } });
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
        if (bodyShells.length !== 1) return fail(body, 'multiple-shell bodies are not supported yet');
        const shellIds: number[] = [];
        for (const shell of bodyShells) {
            if (usedShells.has(shell.index) || reference(shell, 'body') !== body.index) return fail(shell, 'shell ownership disagrees with BODY');
            usedShells.add(shell.index);
            const faceIds: number[] = [];
            for (const face of chain(shell, 'face', 14, 'next')) {
                if (usedFaces.has(face.index) || reference(face, 'shell') !== shell.index) return fail(face, 'face ownership disagrees with SHELL');
                usedFaces.add(face.index);
                const surfaceNode = target(face, 'surface');
                const surface = surfaceFor(surfaceNode);
                const loopIds: number[] = [];
                for (const loop of chain(face, 'loop', 15, 'next')) {
                    if (usedLoops.has(loop.index) || reference(loop, 'face') !== face.index) return fail(loop, 'loop ownership disagrees with FACE');
                    usedLoops.add(loop.index);
                    const fins = chain(loop, 'halfedge', 17, 'forward', true);
                    if (fins.length === 0) return fail(loop, 'natural boundaries are not supported yet');
                    const mapped = fins.map((fin, index) => {
                        if (usedFins.has(fin.index) || reference(fin, 'loop') !== loop.index ||
                            reference(fin, 'backward') !== fins[(index + fins.length - 1) % fins.length].index) {
                            return fail(fin, 'inconsistent loop cycle');
                        }
                        usedFins.add(fin.index);
                        if (reference(fin, 'edge') === 1) return fail(fin, 'vertex-only trim loops are not supported yet');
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
    for (const node of nodes.values()) {
        if ((node.kind === 14 && !usedFaces.has(node.index)) || (node.kind === 15 && !usedLoops.has(node.index)) ||
            (node.kind === 17 && !usedFins.has(node.index))) return fail(node, 'unowned native topology is not supported yet');
    }
    return model;
}