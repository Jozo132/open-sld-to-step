import type { PsModel, PsShell } from './ParasolidToStepMapper.js';

export function isShellTopologicallyClosed(model: PsModel, shell: PsShell): boolean {
    if (shell.faces.length === 0 || new Set(shell.faces).size !== shell.faces.length) return false;

    const faces = new Map(model.faces.map(face => [face.id, face]));
    const loops = new Map(model.loops.map(loop => [loop.id, loop]));
    const edges = new Map(model.edges.map(edge => [edge.id, edge]));
    const vertices = new Set(model.vertices.map(vertex => vertex.id));
    const curves = new Set(model.curves.map(curve => curve.id));
    const surfaces = new Set(model.surfaces.map(surface => surface.id));
    if (faces.size !== model.faces.length || loops.size !== model.loops.length ||
        edges.size !== model.edges.length || vertices.size !== model.vertices.length ||
        curves.size !== model.curves.length || surfaces.size !== model.surfaces.length) return false;

    const uses = new Map<number, Array<{ face: number; forward: boolean }>>();
    const usedLoops = new Set<number>();
    for (const faceId of shell.faces) {
        const face = faces.get(faceId);
        if (!face || !surfaces.has(face.surface)) return false;
        for (const loopId of [face.outerLoop, ...face.innerLoops]) {
            const loop = loops.get(loopId);
            if (!loop || usedLoops.has(loopId) ||
                loop.edges.length !== loop.senses.length) return false;
            usedLoops.add(loopId);
            if (loop.vertex !== undefined) {
                if (!vertices.has(loop.vertex) || loop.edges.length !== 0) return false;
                continue;
            }
            if (loop.edges.length === 0) return false;
            let firstVertex: number | undefined;
            let previousVertex: number | undefined;
            for (const [index, edgeId] of loop.edges.entries()) {
                const edge = edges.get(edgeId);
                const forward = loop.senses[index];
                if (!edge || typeof forward !== 'boolean' || !curves.has(edge.curve) ||
                    !vertices.has(edge.startVertex) || !vertices.has(edge.endVertex)) return false;
                const start = forward ? edge.startVertex : edge.endVertex;
                const end = forward ? edge.endVertex : edge.startVertex;
                if (previousVertex !== undefined && start !== previousVertex) return false;
                firstVertex ??= start;
                previousVertex = end;
                const edgeUses = uses.get(edgeId) ?? [];
                edgeUses.push({ face: faceId, forward });
                if (edgeUses.length > 2) return false;
                uses.set(edgeId, edgeUses);
            }
            if (previousVertex !== firstVertex) return false;
        }
    }

    const neighbors = new Map(shell.faces.map(face => [face, new Set<number>()]));
    for (const edgeUses of uses.values()) {
        if (edgeUses.length !== 2 || edgeUses[0].forward === edgeUses[1].forward) return false;
        neighbors.get(edgeUses[0].face)!.add(edgeUses[1].face);
        neighbors.get(edgeUses[1].face)!.add(edgeUses[0].face);
    }
    const visited = new Set<number>();
    const pending = [shell.faces[0]];
    while (pending.length > 0) {
        const faceId = pending.pop()!;
        if (visited.has(faceId)) continue;
        visited.add(faceId);
        for (const neighbor of neighbors.get(faceId) ?? []) {
            if (!visited.has(neighbor)) pending.push(neighbor);
        }
    }
    return visited.size === shell.faces.length;
}