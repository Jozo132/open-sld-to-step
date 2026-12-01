/**
 * ParasolidToStepMapper.ts
 *
 * Conceptual stub for the Parasolid BRep → STEP (ISO 10303) translation
 * engine.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * Architecture overview
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The full translation pipeline consists of four stages:
 *
 *  1. Parasolid Block Parser
 *     Reads the Parasolid binary (.x_b) or text (.x_t) stream, reconstructs
 *     the BRep topology graph:
 *       Body → Lump → Shell → Face → Loop → Edge → Vertex
 *     Each entity type corresponds to a well-defined Parasolid block type.
 *     Reference: public Parasolid schema documentation and clean-room analysis.
 *
 *  2. Geometry Kernel Bridge (WASM)
 *     Computationally intensive tasks (surface/curve evaluation, tolerance
 *     checks, manifold validation) are delegated to an AssemblyScript WASM
 *     module built separately under `wasm/assembly/`.
 *     The TypeScript host calls into the WASM module via a thin adapter.
 *
 *  3. STEP Entity Builder
 *     Maps each topological entity to its STEP (AP214 / AP242) counterpart:
 *
 *       Parasolid entity          → STEP entity
 *       ─────────────────────────────────────────────
 *       Body                      → MANIFOLD_SOLID_BREP
 *       Shell                     → CLOSED_SHELL / OPEN_SHELL
 *       Face                      → ADVANCED_FACE
 *       Loop                      → FACE_BOUND / FACE_OUTER_BOUND
 *       Edge                      → EDGE_CURVE
 *       Vertex                    → VERTEX_POINT
 *       Plane surface             → PLANE
 *       Cylindrical surface       → CYLINDRICAL_SURFACE
 *       B-spline surface          → B_SPLINE_SURFACE_WITH_KNOTS
 *       Line curve                → LINE
 *       Circle curve              → CIRCLE
 *       B-spline curve            → B_SPLINE_CURVE_WITH_KNOTS
 *       Cartesian point           → CARTESIAN_POINT
 *       Direction vector          → DIRECTION
 *       Axis placement            → AXIS2_PLACEMENT_3D
 *
 *  4. STEP File Writer
 *     Serialises the entity graph to ISO 10303-21 "exchange structure" text:
 *       - ISO 10303-21 header section (FILE_DESCRIPTION, FILE_NAME, FILE_SCHEMA)
 *       - DATA section with numbered entity instances (#1, #2, …)
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * Constraints
 * ─────────────────────────────────────────────────────────────────────────────
 *  - No proprietary Dassault / Siemens APIs are used.
 *  - All parsing is based on public ISO specifications and clean-room analysis.
 *  - The WASM module is optional; if absent the mapper operates in pure-JS mode
 *    with reduced geometry capabilities.
 */

import { isShellTopologicallyClosed } from './validateTopology.js';

// ── Parasolid entity stubs ────────────────────────────────────────────────────

/** 3-D Cartesian point. */
export interface PsPoint {
    x: number;
    y: number;
    z: number;
}

/** Direction (unit) vector. */
export interface PsDirection {
    x: number;
    y: number;
    z: number;
}

/** Topological vertex. */
export interface PsVertex {
    id: number;
    position: PsPoint;
}

/** Parametric curve representation (edge geometry). */
export interface PsCurve {
    id: number;
    /** 'line' | 'circle' | 'ellipse' | 'bspline' | 'unknown' */
    curveType: string;
    /** Raw parameter bytes / coefficients (to be fully decoded). */
    params: unknown;
}

/** Topological edge connecting two vertices along a curve. */
export interface PsEdge {
    id: number;
    startVertex: number; // ref to PsVertex.id
    endVertex: number;
    curve: number; // ref to PsCurve.id
    sense: boolean; // true = same sense as underlying curve
}

/** Parametric surface representation (face geometry). */
export interface PsSurface {
    id: number;
    /** 'plane' | 'cylinder' | 'cone' | 'sphere' | 'torus' | 'bspline' | 'unknown' */
    surfaceType: string;
    /** Raw parameter bytes / coefficients (to be fully decoded). */
    params: unknown;
}

/** Loop of edges bounding a face. */
export interface PsLoop {
    id: number;
    vertex?: number;
    edges: number[]; // ordered list of PsEdge.id refs
    senses: boolean[]; // edge orientations within the loop
}

/** Bounded surface (face). */
export interface PsFace {
    id: number;
    surface: number; // ref to PsSurface.id
    outerLoop: number; // ref to PsLoop.id
    innerLoops: number[]; // ref to PsLoop.id
    sense: boolean;
    unclassifiedBounds?: boolean;
}

/** Connected set of faces forming a shell. */
export interface PsShell {
    id: number;
    faces: number[]; // refs to PsFace.id
    closed: boolean;
}

/** Complete solid body. */
export interface PsBody {
    id: number;
    shells: number[]; // refs to PsShell.id
}

/** Fully parsed Parasolid BRep model. */
export interface PsModel {
    bodies: PsBody[];
    shells: PsShell[];
    faces: PsFace[];
    loops: PsLoop[];
    edges: PsEdge[];
    vertices: PsVertex[];
    curves: PsCurve[];
    surfaces: PsSurface[];
}

// ── STEP entity stubs ─────────────────────────────────────────────────────────

/** A single STEP entity instance destined for the DATA section. */
export interface StepEntity {
    /** Auto-assigned sequential ID (#1, #2, …). */
    id: number;
    /** STEP entity type name, e.g. 'CARTESIAN_POINT'. */
    type: string;
    /** Pre-serialised attribute list, e.g. `"'origin'",(0.,0.,0.)`. */
    attrs: string;
    components?: Array<{ type: string; attrs: string }>;
}

// ── Mapper class ──────────────────────────────────────────────────────────────

/**
 * Translates a parsed {@link PsModel} into a list of STEP entities that can be
 * written to an ISO 10303-21 exchange file.
 *
 * Produces a valid AP214 STEP file with:
 *  - Geometric context (units, uncertainty)
 *  - Product/shape metadata
 *  - Full BRep topology chain:
 *      MANIFOLD_SOLID_BREP → CLOSED/OPEN_SHELL → ADVANCED_FACE →
 *      FACE_OUTER_BOUND → EDGE_LOOP → ORIENTED_EDGE → EDGE_CURVE →
 *      VERTEX_POINT → CARTESIAN_POINT
 *  - Surface/curve geometry with proper AXIS2_PLACEMENT_3D
 */
export class ParasolidToStepMapper {
    private entities: StepEntity[] = [];
    private nextId = 1;

    /** Allocate a new STEP entity ID and register the entity. */
    private addEntity(type: string, attrs: string): number {
        const id = this.nextId++;
        this.entities.push({ id, type, attrs });
        return id;
    }

    private addComplexEntity(components: NonNullable<StepEntity['components']>): number {
        const id = this.nextId++;
        this.entities.push({
            id,
            type: `(${components.map(component => component.type).join(',')})`,
            attrs: '',
            components,
        });
        return id;
    }

    /**
     * Format a floating-point number for STEP output.
     * STEP requires at least one decimal digit (e.g. "0." not "0").
     */
    private static fmtFloat(v: number): string {
        if (!Number.isFinite(v)) throw new Error('STEP export requires finite coordinates and parameters.');
        const [mantissa, exponent] = (Number.isInteger(v) ? v.toFixed(1) : v.toPrecision(15)).split(/[eE]/);
        const real = mantissa.includes('.') ? mantissa : `${mantissa}.`;
        return exponent === undefined ? real : `${real}E${exponent}`;
    }

    /** STEP output declares radians, so normalize degree-like stored cone angles. */
    private static normalizePlaneAngle(v: number): number {
        if (!Number.isFinite(v)) return 0;
        return Math.abs(v) > Math.PI ? (v * Math.PI / 180) : v;
    }

    /** Emit a CARTESIAN_POINT entity. */
    private addPoint(label: string, x: number, y: number, z: number): number {
        const f = ParasolidToStepMapper.fmtFloat;
        return this.addEntity('CARTESIAN_POINT', `'${label}',(${f(x)},${f(y)},${f(z)})`)
    }

    /** Emit a DIRECTION entity. Normalizes to unit length for STEP compliance. */
    private addDirection(label: string, x: number, y: number, z: number): number {
        const mag = Math.sqrt(x * x + y * y + z * z);
        if (mag > 1e-15) { x /= mag; y /= mag; z /= mag; }
        const f = ParasolidToStepMapper.fmtFloat;
        return this.addEntity('DIRECTION', `'${label}',(${f(x)},${f(y)},${f(z)})`);
    }

    /** Emit an AXIS2_PLACEMENT_3D entity. */
    private addAxis2Placement(
        label: string,
        origin: { x: number; y: number; z: number },
        axisZ: { x: number; y: number; z: number },
        refX: { x: number; y: number; z: number },
    ): number {
        const axisLength = Math.hypot(axisZ.x, axisZ.y, axisZ.z);
        if (!Number.isFinite(axisLength) || axisLength < 1e-15) {
            throw new Error('STEP export requires a nonzero finite placement axis.');
        }
        const axis = { x: axisZ.x / axisLength, y: axisZ.y / axisLength, z: axisZ.z / axisLength };
        const projectReference = (direction: PsPoint): PsPoint => {
            const projection = direction.x * axis.x + direction.y * axis.y + direction.z * axis.z;
            return {
                x: direction.x - projection * axis.x,
                y: direction.y - projection * axis.y,
                z: direction.z - projection * axis.z,
            };
        };
        let reference = projectReference(refX);
        const referenceLength = Math.hypot(reference.x, reference.y, reference.z);
        if (!Number.isFinite(referenceLength)) {
            throw new Error('STEP export requires a finite placement reference direction.');
        }
        if (referenceLength < 1e-15) {
            const fallback = Math.abs(axis.x) <= Math.abs(axis.y) && Math.abs(axis.x) <= Math.abs(axis.z)
                ? { x: 1, y: 0, z: 0 }
                : Math.abs(axis.y) <= Math.abs(axis.z)
                    ? { x: 0, y: 1, z: 0 }
                    : { x: 0, y: 0, z: 1 };
            reference = projectReference(fallback);
        }
        const ptId = this.addPoint(label, origin.x, origin.y, origin.z);
        const zId = this.addDirection('', axis.x, axis.y, axis.z);
        const xId = this.addDirection('', reference.x, reference.y, reference.z);
        return this.addEntity('AXIS2_PLACEMENT_3D', `'${label}',#${ptId},#${zId},#${xId}`);
    }

    /**
     * Emit the standard AP214 context entities required by every valid STEP file:
     *  - APPLICATION_CONTEXT
     *  - APPLICATION_PROTOCOL_DEFINITION
     *  - PRODUCT_CONTEXT / PRODUCT_DEFINITION_CONTEXT
     *  - Length/angle units and uncertainty
     *  - GEOMETRIC_REPRESENTATION_CONTEXT
     *
     * Returns the IDs needed to wire up shapes.
     */
    private emitContext(): {
        appCtxId: number;
        prodCtxId: number;
        prodDefCtxId: number;
        geoCtxId: number;
    } {
        // Application context
        const appCtxId = this.addEntity(
            'APPLICATION_CONTEXT',
            "'automotive_design'",
        );
        this.addEntity(
            'APPLICATION_PROTOCOL_DEFINITION',
            `'international standard','automotive_design',2003,#${appCtxId}`,
        );

        // Product context
        const prodCtxId = this.addEntity(
            'PRODUCT_CONTEXT',
            `'',#${appCtxId},'mechanical'`,
        );

        // Product definition context
        const prodDefCtxId = this.addEntity(
            'PRODUCT_DEFINITION_CONTEXT',
            `'detailed design',#${appCtxId},'design'`,
        );

        // Units: millimetres, radians, steradian
        const mmId = this.addComplexEntity([
            { type: 'LENGTH_UNIT', attrs: '' },
            { type: 'NAMED_UNIT', attrs: '*' },
            { type: 'SI_UNIT', attrs: '.MILLI.,.METRE.' },
        ]);
        const radId = this.addComplexEntity([
            { type: 'NAMED_UNIT', attrs: '*' },
            { type: 'PLANE_ANGLE_UNIT', attrs: '' },
            { type: 'SI_UNIT', attrs: '$,.RADIAN.' },
        ]);
        const srId = this.addComplexEntity([
            { type: 'NAMED_UNIT', attrs: '*' },
            { type: 'SI_UNIT', attrs: '$,.STERADIAN.' },
            { type: 'SOLID_ANGLE_UNIT', attrs: '' },
        ]);

        // Uncertainty measure
        const uncMeasId = this.addEntity(
            'UNCERTAINTY_MEASURE_WITH_UNIT',
            `LENGTH_MEASURE(1.E-07),#${mmId},'distance_accuracy_value','Maximum model space distance'`,
        );

        // Combined geometric context
        const geoCtxId = this.addComplexEntity([
            { type: 'GEOMETRIC_REPRESENTATION_CONTEXT', attrs: '3' },
            { type: 'GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT', attrs: `(#${uncMeasId})` },
            { type: 'GLOBAL_UNIT_ASSIGNED_CONTEXT', attrs: `(#${mmId},#${radId},#${srId})` },
            { type: 'REPRESENTATION_CONTEXT', attrs: "'Context3D',''" },
        ]);

        return { appCtxId, prodCtxId, prodDefCtxId, geoCtxId: geoCtxId };
    }

    /**
     * Emit product metadata: PRODUCT → PRODUCT_DEFINITION_FORMATION →
     * PRODUCT_DEFINITION → PRODUCT_DEFINITION_SHAPE.
     *
     * Returns { prodDefShapeId } for wiring to shape representation.
     */
    private emitProductMetadata(
        productName: string,
        ctx: { prodCtxId: number; prodDefCtxId: number },
    ): { prodDefShapeId: number } {
        // Product context is already emitted; grab its neighbours
        const prodId = this.addEntity(
            'PRODUCT',
            `'${productName}','${productName}','',(#${ctx.prodCtxId})`,
        );
        const pdfId = this.addEntity(
            'PRODUCT_DEFINITION_FORMATION',
            `'','',#${prodId}`,
        );
        const pdId = this.addEntity(
            'PRODUCT_DEFINITION',
            `'design','',#${pdfId},#${ctx.prodDefCtxId}`,
        );
        const prodDefShapeId = this.addEntity(
            'PRODUCT_DEFINITION_SHAPE',
            `'','',#${pdId}`,
        );
        return { prodDefShapeId };
    }

    /**
     * Map a {@link PsModel} to a flat list of STEP entities.
     *
     * Produces a fully valid AP214 entity graph when the model contains
     * geometry data.  For empty models, returns an empty list (preserving
     * backward compatibility with existing tests).
     */
    mapModel(model: PsModel): StepEntity[] {
        this.entities = [];
        this.nextId = 1;

        // ── Early exit for truly empty models ───────────────────────────
        if (
            model.vertices.length === 0 &&
            model.bodies.length === 0
        ) {
            return [];
        }

        // ── Context & product metadata ──────────────────────────────────
        const ctx = this.emitContext();
        const { prodDefShapeId } = this.emitProductMetadata(
            'Converted Part',
            ctx,
        );

        // ── Map vertices → CARTESIAN_POINT + VERTEX_POINT ──────────────
        // Only emit vertices that are referenced by edges or vertex loops.
        // This avoids inflating the VERTEX_POINT count with extraction
        // artifacts (brute-force scan false-positives, etc.).
        // If no edges exist, emit all vertices for backward compatibility.
        const usedVertexIds = new Set<number>();
        for (const e of model.edges) {
            usedVertexIds.add(e.startVertex);
            usedVertexIds.add(e.endVertex);
        }
        for (const loop of model.loops) {
            if (loop.vertex !== undefined) usedVertexIds.add(loop.vertex);
        }
        const vertexStepIds = new Map<number, number>();
        for (const v of model.vertices) {
            if (usedVertexIds.size > 0 && !usedVertexIds.has(v.id)) continue;
            const ptId = this.addPoint('', v.position.x, v.position.y, v.position.z);
            const vtxId = this.addEntity('VERTEX_POINT', `'',#${ptId}`);
            vertexStepIds.set(v.id, vtxId);
        }

        // ── Map curves → proper geometry entities ───────────────────────
        const curveStepIds = new Map<number, number>();
        for (const c of model.curves) {
            let curveId: number;

            if (c.curveType === 'line' && c.params && typeof c.params === 'object') {
                const p = c.params as { start?: PsPoint; end?: PsPoint };
                if (p.start && p.end) {
                    const ptId = this.addPoint('', p.start.x, p.start.y, p.start.z);
                    // Direction from start to end
                    const dx = p.end.x - p.start.x;
                    const dy = p.end.y - p.start.y;
                    const dz = p.end.z - p.start.z;
                    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
                    const nx = len > 0 ? dx / len : 1;
                    const ny = len > 0 ? dy / len : 0;
                    const nz = len > 0 ? dz / len : 0;
                    const dirId = this.addDirection('', nx, ny, nz);
                    const vecId = this.addEntity(
                        'VECTOR',
                        `'',#${dirId},${ParasolidToStepMapper.fmtFloat(len)}`,
                    );
                    curveId = this.addEntity('LINE', `'',#${ptId},#${vecId}`);
                } else {
                    throw new Error(`STEP export requires start and end points for line ${c.id}.`);
                }
            } else if (c.curveType === 'circle' && c.params && typeof c.params === 'object') {
                const p = c.params as { center?: PsPoint; normal?: PsPoint; radius?: number; refDirection?: PsPoint };
                const center = p.center ?? { x: 0, y: 0, z: 0 };
                const normal = p.normal ?? { x: 0, y: 0, z: 1 };
                const radius = p.radius ?? 1;
                const axisId = this.addAxis2Placement('', center, normal, p.refDirection ?? { x: 1, y: 0, z: 0 });
                curveId = this.addEntity(
                    'CIRCLE',
                    `'',#${axisId},${ParasolidToStepMapper.fmtFloat(radius)}`,
                );
            } else if (c.curveType === 'ellipse' && c.params && typeof c.params === 'object') {
                const p = c.params as { center: PsPoint; normal: PsPoint; refDirection: PsPoint; majorRadius: number; minorRadius: number };
                if (!p.center || !p.normal || !p.refDirection || !Number.isFinite(p.majorRadius) ||
                    !Number.isFinite(p.minorRadius) || p.minorRadius <= 0 || p.majorRadius < p.minorRadius) {
                    throw new Error(`STEP export requires a valid frame and ordered positive radii for ellipse ${c.id}.`);
                }
                const axisId = this.addAxis2Placement('', p.center, p.normal, p.refDirection);
                curveId = this.addEntity('ELLIPSE', `'',#${axisId},${ParasolidToStepMapper.fmtFloat(p.majorRadius)},${ParasolidToStepMapper.fmtFloat(p.minorRadius)}`);
            } else if (c.curveType === 'bspline' && c.params && typeof c.params === 'object') {
                const p = c.params as { degree: number; controlPoints: PsPoint[]; knots: number[]; multiplicities: number[]; weights?: number[]; periodic?: boolean };
                if (!Number.isInteger(p.degree) || p.degree < 1 || p.degree > 25 || !Array.isArray(p.controlPoints) ||
                    p.controlPoints.length <= p.degree || !Array.isArray(p.knots) || !Array.isArray(p.multiplicities) ||
                    p.knots.length < 2 || p.knots.length !== p.multiplicities.length ||
                    !p.knots.every((knot, index) => Number.isFinite(knot) && (index === 0 || knot > p.knots[index - 1])) ||
                    !p.multiplicities.every((value, index) => Number.isInteger(value) && value > 0 && value <=
                        (index === 0 || index === p.knots.length - 1 ? p.degree + 1 : p.degree)) ||
                    p.multiplicities.reduce((sum, value) => sum + value, 0) !== p.controlPoints.length + p.degree + 1 ||
                    (p.weights !== undefined && (!Array.isArray(p.weights) || p.weights.length !== p.controlPoints.length ||
                        !p.weights.every(weight => Number.isFinite(weight) && weight > 0))) ||
                    (p.periodic !== undefined && typeof p.periodic !== 'boolean')) {
                    throw new Error(`STEP export requires valid B-spline data for curve ${c.id}.`);
                }
                const controls = p.controlPoints.map(point => {
                    if (!point || ![point.x, point.y, point.z].every(Number.isFinite)) throw new Error(`Non-finite B-spline control point for curve ${c.id}.`);
                    return `#${this.addPoint('', point.x, point.y, point.z)}`;
                }).join(',');
                const knots = p.knots.map(knot => ParasolidToStepMapper.fmtFloat(knot)).join(',');
                const first = p.controlPoints[0];
                const last = p.controlPoints[p.controlPoints.length - 1];
                const closed = p.periodic || (first.x === last.x && first.y === last.y && first.z === last.z) ? '.T.' : '.F.';
                const splineAttrs = `${p.degree},(${controls}),.UNSPECIFIED.,${closed},.U.`;
                const knotAttrs = `(${p.multiplicities.join(',')}),(${knots}),.UNSPECIFIED.`;
                curveId = p.weights ? this.addComplexEntity([
                    { type: 'BOUNDED_CURVE', attrs: '' },
                    { type: 'B_SPLINE_CURVE', attrs: splineAttrs },
                    { type: 'B_SPLINE_CURVE_WITH_KNOTS', attrs: knotAttrs },
                    { type: 'CURVE', attrs: '' },
                    { type: 'GEOMETRIC_REPRESENTATION_ITEM', attrs: '' },
                    { type: 'RATIONAL_B_SPLINE_CURVE', attrs: `(${p.weights.map(weight => ParasolidToStepMapper.fmtFloat(weight)).join(',')})` },
                    { type: 'REPRESENTATION_ITEM', attrs: "''" },
                ]) : this.addEntity('B_SPLINE_CURVE_WITH_KNOTS', `'',${splineAttrs},${knotAttrs}`);
            } else {
                throw new Error(`STEP export for curve type "${c.curveType}" is not supported yet.`);
            }
            curveStepIds.set(c.id, curveId);
        }

        // ── Map edges → EDGE_CURVE ──────────────────────────────────────
        const edgeStepIds = new Map<number, number>();
        for (const e of model.edges) {
            const sv = vertexStepIds.get(e.startVertex);
            const ev = vertexStepIds.get(e.endVertex);
            const cv = curveStepIds.get(e.curve);
            if (sv === undefined || ev === undefined || cv === undefined) continue;
            const edgeId = this.addEntity(
                'EDGE_CURVE',
                `'',#${sv},#${ev},#${cv},${e.sense ? '.T.' : '.F.'}`,
            );
            edgeStepIds.set(e.id, edgeId);
        }

        // ── Map surfaces → surface entities with AXIS2_PLACEMENT_3D ─────
        const surfaceStepIds = new Map<number, number>();
        const mapSurface = (s: PsSurface, depth = 0): number => {
            const existing = surfaceStepIds.get(s.id);
            if (existing !== undefined) return existing;
            if (depth > 16) throw new Error('STEP surface support nesting exceeds the limit.');
            let surfId: number;
            const p = (s.params && typeof s.params === 'object') ? s.params as Record<string, unknown> : {};

            switch (s.surfaceType) {
                case 'extrusion':
                case 'revolution': {
                    const profile = curveStepIds.get(p.profileCurve as number);
                    if (profile === undefined) throw new Error(`STEP export requires a resolved profile for surface ${s.id}.`);
                    const axis = (s.surfaceType === 'extrusion' ? p.direction : p.axis) as PsPoint;
                    if (!axis || ![axis.x, axis.y, axis.z].every(Number.isFinite) || Math.abs(Math.hypot(axis.x, axis.y, axis.z) - 1) > 1e-6) {
                        throw new Error(`STEP export requires a unit sweep axis for surface ${s.id}.`);
                    }
                    const direction = this.addEntity('DIRECTION', `'',(${[axis.x, axis.y, axis.z].map(ParasolidToStepMapper.fmtFloat).join(',')})`);
                    if (s.surfaceType === 'extrusion') {
                        const vector = this.addEntity('VECTOR', `'',#${direction},1.0`);
                        surfId = this.addEntity('SURFACE_OF_LINEAR_EXTRUSION', `'',#${profile},#${vector}`);
                    } else {
                        const origin = p.origin as PsPoint;
                        if (!origin || ![origin.x, origin.y, origin.z].every(Number.isFinite)) throw new Error(`STEP export requires a finite spin origin for surface ${s.id}.`);
                        const point = this.addPoint('', origin.x, origin.y, origin.z);
                        const placement = this.addEntity('AXIS1_PLACEMENT', `'',#${point},#${direction}`);
                        surfId = this.addEntity('SURFACE_OF_REVOLUTION', `'',#${profile},#${placement}`);
                    }
                    break;
                }
                case 'offset': {
                    const basis = model.surfaces.find(surface => surface.id === p.basisSurface);
                    if (!basis || !Number.isFinite(p.distance)) throw new Error(`STEP export requires a finite offset and a resolved basis for surface ${s.id}.`);
                    const support = mapSurface(basis, depth + 1);
                    surfId = this.addEntity('OFFSET_SURFACE', `'',#${support},${ParasolidToStepMapper.fmtFloat(p.distance as number)},.U.`);
                    break;
                }
                case 'plane': {
                    const origin = (p.origin as PsPoint) ?? { x: 0, y: 0, z: 0 };
                    const normal = (p.normal as PsPoint) ?? { x: 0, y: 0, z: 1 };
                    const refDir = (p.refDirection as PsPoint) ?? (normal.z !== 0
                        ? { x: 1, y: 0, z: 0 }
                        : { x: 0, y: 0, z: 1 });
                    const axisId = this.addAxis2Placement('', origin, normal, refDir);
                    surfId = this.addEntity('PLANE', `'',#${axisId}`);
                    break;
                }
                case 'cylinder': {
                    const origin = (p.origin as PsPoint) ?? { x: 0, y: 0, z: 0 };
                    const axis = (p.axis as PsPoint) ?? { x: 0, y: 0, z: 1 };
                    const radius = (p.radius as number) ?? 1;
                    const axisId = this.addAxis2Placement('', origin, axis, (p.refDirection as PsPoint) ?? { x: 1, y: 0, z: 0 });
                    surfId = this.addEntity(
                        'CYLINDRICAL_SURFACE',
                        `'',#${axisId},${ParasolidToStepMapper.fmtFloat(radius)}`,
                    );
                    break;
                }
                case 'cone': {
                    const origin = (p.origin as PsPoint) ?? { x: 0, y: 0, z: 0 };
                    const axis = (p.axis as PsPoint) ?? { x: 0, y: 0, z: 1 };
                    const radius = (p.radius as number) ?? 1;
                    const signedAngle = (p.halfAngle as number) ?? 0.5;
                    const halfAngle = ParasolidToStepMapper.normalizePlaneAngle(Math.abs(signedAngle));
                    const stepAxis = signedAngle < 0 ? { x: -axis.x, y: -axis.y, z: -axis.z } : axis;
                    const axisId = this.addAxis2Placement('', origin, stepAxis, (p.refDirection as PsPoint) ?? { x: 1, y: 0, z: 0 });
                    const f = ParasolidToStepMapper.fmtFloat;
                    surfId = this.addEntity(
                        'CONICAL_SURFACE',
                        `'',#${axisId},${f(radius)},${f(halfAngle)}`,
                    );
                    break;
                }
                case 'sphere': {
                    const origin = (p.origin as PsPoint) ?? { x: 0, y: 0, z: 0 };
                    const radius = (p.radius as number) ?? 1;
                    const axisId = this.addAxis2Placement('', origin, (p.axis as PsPoint) ?? { x: 0, y: 0, z: 1 }, (p.refDirection as PsPoint) ?? { x: 1, y: 0, z: 0 });
                    surfId = this.addEntity(
                        'SPHERICAL_SURFACE',
                        `'',#${axisId},${ParasolidToStepMapper.fmtFloat(radius)}`,
                    );
                    break;
                }
                case 'torus': {
                    const origin = (p.origin as PsPoint) ?? { x: 0, y: 0, z: 0 };
                    const axis = (p.axis as PsPoint) ?? { x: 0, y: 0, z: 1 };
                    const majorR = (p.majorRadius as number) ?? 2;
                    const minorR = (p.minorRadius as number) ?? 0.5;
                    const axisId = this.addAxis2Placement('', origin, axis, (p.refDirection as PsPoint) ?? { x: 1, y: 0, z: 0 });
                    const f = ParasolidToStepMapper.fmtFloat;
                    surfId = this.addEntity(
                        'TOROIDAL_SURFACE',
                        `'',#${axisId},${f(majorR)},${f(minorR)}`,
                    );
                    break;
                }
                case 'bspline': {
                    const grid = p.controlPoints as PsPoint[][];
                    const weights = p.weights as number[][] | undefined;
                    const validAxis = (degree: number, count: number, knots: number[], multiplicities: number[]) =>
                        Number.isInteger(degree) && degree > 0 && degree <= 25 && count > degree &&
                        Array.isArray(knots) && Array.isArray(multiplicities) && knots.length >= 2 && knots.length === multiplicities.length &&
                        knots.every((knot, index) => Number.isFinite(knot) && (index === 0 || knot > knots[index - 1])) &&
                        multiplicities.every((value, index) => Number.isInteger(value) && value > 0 && value <=
                            (index === 0 || index === knots.length - 1 ? degree + 1 : degree)) &&
                        multiplicities.reduce((sum, value) => sum + value, 0) === count + degree + 1;
                    if (!Array.isArray(grid) || grid.length < 2 || !Array.isArray(grid[0]) ||
                        !grid.every(row => Array.isArray(row) && row.length === grid[0].length) ||
                        !validAxis(p.uDegree as number, grid.length, p.uKnots as number[], p.uMultiplicities as number[]) ||
                        !validAxis(p.vDegree as number, grid[0].length, p.vKnots as number[], p.vMultiplicities as number[]) ||
                        (weights !== undefined && (!Array.isArray(weights) || weights.length !== grid.length ||
                            !weights.every(row => Array.isArray(row) && row.length === grid[0].length && row.every(weight => Number.isFinite(weight) && weight > 0))))) {
                        throw new Error(`STEP export requires valid B-spline surface data for surface ${s.id}.`);
                    }
                    const controls = grid.map(row => `(${row.map(point => {
                        if (!point || ![point.x, point.y, point.z].every(Number.isFinite)) throw new Error(`Non-finite B-spline control point for surface ${s.id}.`);
                        return `#${this.addPoint('', point.x, point.y, point.z)}`;
                    }).join(',')})`).join(',');
                    const f = ParasolidToStepMapper.fmtFloat;
                    const splineAttrs = `${p.uDegree},${p.vDegree},(${controls}),.UNSPECIFIED.,${p.uPeriodic === true ? '.T.' : '.U.'},${p.vPeriodic === true ? '.T.' : '.U.'},.U.`;
                    const knotAttrs = `(${(p.uMultiplicities as number[]).join(',')}),(${(p.vMultiplicities as number[]).join(',')}),(${(p.uKnots as number[]).map(f).join(',')}),(${(p.vKnots as number[]).map(f).join(',')}),.UNSPECIFIED.`;
                    surfId = weights ? this.addComplexEntity([
                        { type: 'BOUNDED_SURFACE', attrs: '' },
                        { type: 'B_SPLINE_SURFACE', attrs: splineAttrs },
                        { type: 'B_SPLINE_SURFACE_WITH_KNOTS', attrs: knotAttrs },
                        { type: 'GEOMETRIC_REPRESENTATION_ITEM', attrs: '' },
                        { type: 'RATIONAL_B_SPLINE_SURFACE', attrs: `(${weights.map(row => `(${row.map(f).join(',')})`).join(',')})` },
                        { type: 'REPRESENTATION_ITEM', attrs: "''" },
                        { type: 'SURFACE', attrs: '' },
                    ]) : this.addEntity('B_SPLINE_SURFACE_WITH_KNOTS', `'',${splineAttrs},${knotAttrs}`);
                    break;
                }
                default:
                    throw new Error(`STEP export for surface type "${s.surfaceType}" is not supported yet.`);
            }
            surfaceStepIds.set(s.id, surfId);
            return surfId;
        };
        for (const surface of model.surfaces) mapSurface(surface);

        // ── Map loops → EDGE_LOOP + FACE_BOUND ─────────────────────────
        const loopStepIds = new Map<number, number>();
        for (const l of model.loops) {
            if (l.vertex !== undefined) {
                const vertexId = vertexStepIds.get(l.vertex);
                if (vertexId === undefined || l.edges.length !== 0 || l.senses.length !== 0) {
                    throw new Error(`STEP export requires one resolved vertex and no edges for vertex loop ${l.id}.`);
                }
                loopStepIds.set(l.id, this.addEntity('VERTEX_LOOP', `'',#${vertexId}`));
                continue;
            }
            const orientedEdges = l.edges.map((eid, idx) => {
                const stepEdgeId = edgeStepIds.get(eid);
                if (stepEdgeId === undefined) return '';
                const sense = l.senses[idx] ? '.T.' : '.F.';
                const oeId = this.addEntity(
                    'ORIENTED_EDGE',
                    `'',*,*,#${stepEdgeId},${sense}`,
                );
                return `#${oeId}`;
            }).filter(Boolean);

            const edgeLoopId = this.addEntity(
                'EDGE_LOOP',
                `'',(${orientedEdges.join(',')})`,
            );
            loopStepIds.set(l.id, edgeLoopId);
        }

        // ── Map faces → ADVANCED_FACE ───────────────────────────────────
        const faceStepIds = new Map<number, number>();
        for (const f of model.faces) {
            const surfId = surfaceStepIds.get(f.surface);
            const outerLoopId = loopStepIds.get(f.outerLoop);
            if (surfId === undefined || outerLoopId === undefined) continue;

            const bounds: string[] = [];
            const outerBoundId = this.addEntity(
                f.unclassifiedBounds ? 'FACE_BOUND' : 'FACE_OUTER_BOUND',
                `'',#${outerLoopId},.T.`,
            );
            bounds.push(`#${outerBoundId}`);

            for (const il of f.innerLoops) {
                const innerLoopId = loopStepIds.get(il);
                if (innerLoopId === undefined) continue;
                const innerBoundId = this.addEntity(
                    'FACE_BOUND',
                    `'',#${innerLoopId},.T.`,
                );
                bounds.push(`#${innerBoundId}`);
            }

            const sense = f.sense ? '.T.' : '.F.';
            const faceId = this.addEntity(
                'ADVANCED_FACE',
                `'',(${bounds.join(',')}),#${surfId},${sense}`,
            );
            faceStepIds.set(f.id, faceId);
        }

        // ── Map shells → CLOSED_SHELL / OPEN_SHELL ──────────────────────
        const shellStepIds = new Map<number, number>();
        const closedShellIds = new Set<number>();
        for (const sh of model.shells) {
            const faceRefs = sh.faces
                .map(fid => faceStepIds.get(fid))
                .filter((id): id is number => id !== undefined)
                .map(id => `#${id}`);
            const closed = sh.closed && isShellTopologicallyClosed(model, sh);
            if (closed) closedShellIds.add(sh.id);
            const shellId = this.addEntity(
                closed ? 'CLOSED_SHELL' : 'OPEN_SHELL',
                `'',(${faceRefs.join(',')})`,
            );
            shellStepIds.set(sh.id, shellId);
        }

        // ── Map bodies → MANIFOLD_SOLID_BREP ────────────────────────────
        const brepIds: number[] = [];
        let hasSurfaceModels = false;
        for (const b of model.bodies) {
            const shells = b.shells.map(id => shellStepIds.get(id))
                .filter((id): id is number => id !== undefined);
            if (shells.length === 0) continue;
            const solid = b.shells.length === 1 && closedShellIds.has(b.shells[0]);
            const brepId = solid
                ? this.addEntity('MANIFOLD_SOLID_BREP', `'',#${shells[0]}`)
                : this.addEntity('SHELL_BASED_SURFACE_MODEL', `'',(${shells.map(id => `#${id}`).join(',')})`);
            hasSurfaceModels ||= !solid;
            brepIds.push(brepId);
        }

        // ── Shape representation ────────────────────────────────────────
        // Origin axis placement for the representation
        const originId = this.addAxis2Placement(
            '', { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 },
        );

        if (brepIds.length > 0) {
            const items = brepIds.map(id => `#${id}`).join(',');
            const shapeRepId = this.addEntity(
                hasSurfaceModels ? 'SHAPE_REPRESENTATION' : 'ADVANCED_BREP_SHAPE_REPRESENTATION',
                `'',(#${originId},${items}),#${ctx.geoCtxId}`,
            );

            this.addEntity(
                'SHAPE_DEFINITION_REPRESENTATION',
                `#${prodDefShapeId},#${shapeRepId}`,
            );
        } else {
            // No full BRep bodies — emit a shape representation with
            // just the vertex points so the STEP file is still valid.
            const ptRefs = [...vertexStepIds.values()].map(id => `#${id}`);
            const items = ptRefs.length > 0
                ? `#${originId},${ptRefs.join(',')}`
                : `#${originId}`;
            const shapeRepId = this.addEntity(
                'SHAPE_REPRESENTATION',
                `'',(${items}),#${ctx.geoCtxId}`,
            );
            this.addEntity(
                'SHAPE_DEFINITION_REPRESENTATION',
                `#${prodDefShapeId},#${shapeRepId}`,
            );
        }

        return [...this.entities];
    }

    /**
     * Serialise the STEP entity list to an ISO 10303-21 exchange file string.
     *
     * @param entities  Output of {@link mapModel}.
     * @param fileName  Optional file name embedded in the STEP header.
     */
    static toStepFile(entities: StepEntity[], fileName = 'output.stp'): string {
        const now = new Date().toISOString().slice(0, 19);
        const header = [
            'ISO-10303-21;',
            'HEADER;',
            `FILE_DESCRIPTION(('Open SLD-to-STEP conversion'),'2;1');`,
            `FILE_NAME('${fileName.replace(/'/g, "''")}','${now}',(''),(''),'open-sld-to-step','','');`,
            `FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));`,
            'ENDSEC;',
            'DATA;',
        ].join('\n');

        const data = entities
            .map(entity => entity.components
                ? `#${entity.id}=(${entity.components.map(component => `${component.type}(${component.attrs})`).join(' ')});`
                : `#${entity.id}=${entity.type}(${entity.attrs});`)
            .join('\n');

        const footer = 'ENDSEC;\nEND-ISO-10303-21;';

        return `${header}\n${data}\n${footer}\n`;
    }
}
