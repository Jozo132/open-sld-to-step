/**
 * step-conversion.test.ts
 *
 * Integration tests for the end-to-end SLDPRT → STEP conversion pipeline.
 *
 * Tests against the NIST MBE PMI SolidWorks MBD 2018 sample files.
 * Skipped automatically when samples are not downloaded.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { convertSldprtToStep } from '../src/step/convertSldprtToStep.js';
import { ParasolidParser } from '../src/parser/ParasolidParser.js';
import { SldprtContainerParser } from '../src/parser/SldprtContainerParser.js';

// ── Locate samples ──────────────────────────────────────────────────────────

const ROOT = resolve(process.cwd());
const DOWNLOADS_DIR = process.env.NIST_SAMPLES_DIR ?? join(ROOT, 'downloads', 'nist');

function findSldprtFiles(dir: string): string[] {
    const results: string[] = [];
    if (!existsSync(dir)) return results;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) results.push(...findSldprtFiles(full));
        else if (/\.sldprt$/i.test(entry.name)) results.push(full);
    }
    return results;
}

const sampleFiles = findSldprtFiles(DOWNLOADS_DIR);
const hasSamples = sampleFiles.length > 0;
const describeWithSamples = hasSamples ? describe : describe.skip;
const ctc01Path = sampleFiles.find(filePath =>
    basename(filePath).toLowerCase() === 'nist_ctc_01_asme1_rd_sw1802.sldprt',
);
const ctc02Path = sampleFiles.find(filePath =>
    basename(filePath).toLowerCase() === 'nist_ctc_02_asme1_rc_sw1802.sldprt',
);
const ctc03Path = sampleFiles.find(filePath =>
    basename(filePath).toLowerCase() === 'nist_ctc_03_asme1_rc_sw1802.sldprt',
);
const ctc04Path = sampleFiles.find(filePath =>
    basename(filePath).toLowerCase() === 'nist_ctc_04_asme1_rd_sw1802.sldprt',
);
const ctc05Path = sampleFiles.find(filePath =>
    basename(filePath).toLowerCase() === 'nist_ctc_05_asme1_rd_sw1802.sldprt',
);
const ftc06Path = sampleFiles.find(filePath =>
    basename(filePath).toLowerCase() === 'nist_ftc_06_asme1_rd_sw1802.sldprt',
);
const ftc08Path = sampleFiles.find(filePath =>
    basename(filePath).toLowerCase() === 'nist_ftc_08_asme1_rc_sw1802.sldprt',
);
const ftc09Path = sampleFiles.find(filePath =>
    basename(filePath).toLowerCase() === 'nist_ftc_09_asme1_rd_sw1802.sldprt',
);
const ftc10Path = sampleFiles.find(filePath =>
    basename(filePath).toLowerCase() === 'nist_ftc_10_asme1_rb_sw1802.sldprt',
);
const ftc07Path = sampleFiles.find(filePath =>
    basename(filePath).toLowerCase() === 'nist_ftc_07_asme1_rd_sw1802.sldprt',
);
const ftc11Path = sampleFiles.find(filePath =>
    basename(filePath).toLowerCase() === 'nist_ftc_11_asme1_rb_sw1802.sldprt',
);

// ── Shared conversion cache ─────────────────────────────────────────────────
// Each file is read and converted exactly once, then all assertions run against
// the cached result.  This avoids O(files × testBlocks) repeated conversions
// which caused heap exhaustion on large sample sets.

import type { ConversionResult } from '../src/step/convertSldprtToStep.js';

const conversionCache = new Map<string, ConversionResult | null>();

function getCachedConversion(filePath: string): ConversionResult | null {
    if (conversionCache.has(filePath)) return conversionCache.get(filePath)!;
    const buf = readFileSync(filePath);
    const result = convertSldprtToStep(buf, basename(filePath));
    conversionCache.set(filePath, result);
    return result;
}

function legacyRawScanStart(buf: Buffer): number {
    let dataStart = 0x400;
    for (let offset = Math.min(0x1000, buf.length) - 1; offset >= 0x60; offset--) {
        if (buf[offset] === 0x5a) {
            dataStart = offset + 1;
            break;
        }
    }

    return dataStart;
}

function getRawScanStart(parser: ParasolidParser): number {
    return (parser as unknown as { resolveFullScanStart(): number }).resolveFullScanStart();
}

type TestConeParams = {
    origin: { x: number; y: number; z: number };
    axis: { x: number; y: number; z: number };
    radius: number;
    halfAngle: number;
};

type TestSphereParams = {
    origin: { x: number; y: number; z: number };
    radius: number;
};

type TestCylinderParams = {
    origin: { x: number; y: number; z: number };
    axis: { x: number; y: number; z: number };
    radius: number;
};

type TestTorusParams = {
    origin: { x: number; y: number; z: number };
    axis: { x: number; y: number; z: number };
    majorRadius: number;
    minorRadius: number;
};

function canonicalizeTestCone(params: TestConeParams): {
    apex: { x: number; y: number; z: number };
    axis: { x: number; y: number; z: number };
    halfAngle: number;
} {
    const axisLength = Math.hypot(params.axis.x, params.axis.y, params.axis.z) || 1;
    const axis = {
        x: params.axis.x / axisLength,
        y: params.axis.y / axisLength,
        z: params.axis.z / axisLength,
    };
    const halfAngle = Math.abs(params.halfAngle) > Math.PI
        ? (params.halfAngle * Math.PI / 180)
        : params.halfAngle;
    const tanHalfAngle = Math.tan(halfAngle);
    const offset = !isFinite(tanHalfAngle) || Math.abs(tanHalfAngle) < 1e-9
        ? 0
        : params.radius / tanHalfAngle;

    return {
        apex: {
            x: params.origin.x - axis.x * offset,
            y: params.origin.y - axis.y * offset,
            z: params.origin.z - axis.z * offset,
        },
        axis,
        halfAngle,
    };
}

function coneMatchesCanonical(
    actual: TestConeParams,
    expected: TestConeParams,
    positionTol = 0.1,
    angleTol = 0.02,
): boolean {
    const actualCanonical = canonicalizeTestCone(actual);
    const expectedCanonical = canonicalizeTestCone(expected);
    const axisDot =
        actualCanonical.axis.x * expectedCanonical.axis.x +
        actualCanonical.axis.y * expectedCanonical.axis.y +
        actualCanonical.axis.z * expectedCanonical.axis.z;

    return Math.abs(actualCanonical.apex.x - expectedCanonical.apex.x) < positionTol &&
        Math.abs(actualCanonical.apex.y - expectedCanonical.apex.y) < positionTol &&
        Math.abs(actualCanonical.apex.z - expectedCanonical.apex.z) < positionTol &&
        Math.abs(Math.abs(axisDot) - 1) < 0.01 &&
        Math.abs(actualCanonical.halfAngle - expectedCanonical.halfAngle) < angleTol;
}

function sphereMatches(
    actual: TestSphereParams,
    expected: TestSphereParams,
    positionTol = 0.1,
    radiusTol = 0.05,
): boolean {
    return Math.abs(actual.origin.x - expected.origin.x) < positionTol &&
        Math.abs(actual.origin.y - expected.origin.y) < positionTol &&
        Math.abs(actual.origin.z - expected.origin.z) < positionTol &&
        Math.abs(actual.radius - expected.radius) < radiusTol;
}

function cylinderMatches(
    actual: TestCylinderParams,
    expected: TestCylinderParams,
    originTol = 0.1,
    radiusTol = 0.05,
): boolean {
    const actualAxisLength = Math.hypot(actual.axis.x, actual.axis.y, actual.axis.z) || 1;
    const expectedAxisLength = Math.hypot(expected.axis.x, expected.axis.y, expected.axis.z) || 1;
    const actualAxis = {
        x: actual.axis.x / actualAxisLength,
        y: actual.axis.y / actualAxisLength,
        z: actual.axis.z / actualAxisLength,
    };
    const expectedAxis = {
        x: expected.axis.x / expectedAxisLength,
        y: expected.axis.y / expectedAxisLength,
        z: expected.axis.z / expectedAxisLength,
    };
    const axisDot =
        actualAxis.x * expectedAxis.x +
        actualAxis.y * expectedAxis.y +
        actualAxis.z * expectedAxis.z;
    if (Math.abs(Math.abs(axisDot) - 1) >= 0.01) return false;
    if (Math.abs(actual.radius - expected.radius) >= radiusTol) return false;

    const dx = actual.origin.x - expected.origin.x;
    const dy = actual.origin.y - expected.origin.y;
    const dz = actual.origin.z - expected.origin.z;
    const proj = dx * expectedAxis.x + dy * expectedAxis.y + dz * expectedAxis.z;
    const px = dx - proj * expectedAxis.x;
    const py = dy - proj * expectedAxis.y;
    const pz = dz - proj * expectedAxis.z;
    return Math.sqrt(px * px + py * py + pz * pz) < originTol;
}

function torusMatches(
    actual: TestTorusParams,
    expected: TestTorusParams,
    originTol = 0.1,
    radiusTol = 0.05,
): boolean {
    const actualAxisLength = Math.hypot(actual.axis.x, actual.axis.y, actual.axis.z) || 1;
    const expectedAxisLength = Math.hypot(expected.axis.x, expected.axis.y, expected.axis.z) || 1;
    const actualAxis = {
        x: actual.axis.x / actualAxisLength,
        y: actual.axis.y / actualAxisLength,
        z: actual.axis.z / actualAxisLength,
    };
    const expectedAxis = {
        x: expected.axis.x / expectedAxisLength,
        y: expected.axis.y / expectedAxisLength,
        z: expected.axis.z / expectedAxisLength,
    };
    const axisDot =
        actualAxis.x * expectedAxis.x +
        actualAxis.y * expectedAxis.y +
        actualAxis.z * expectedAxis.z;
    if (Math.abs(Math.abs(axisDot) - 1) >= 0.01) return false;
    if (Math.abs(actual.majorRadius - expected.majorRadius) >= radiusTol) return false;
    if (Math.abs(actual.minorRadius - expected.minorRadius) >= radiusTol) return false;

    const dx = actual.origin.x - expected.origin.x;
    const dy = actual.origin.y - expected.origin.y;
    const dz = actual.origin.z - expected.origin.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz) < originTol;
}

// ── ParasolidParser unit tests ──────────────────────────────────────────────

afterAll(() => {
    conversionCache.clear();
});

describe('ParasolidParser', () => {
    it('returns null header for non-Parasolid buffer', () => {
        const parser = new ParasolidParser(Buffer.from('not a parasolid file'));
        expect(parser.parseHeader()).toBeNull();
    });

    it('returns null header for empty buffer', () => {
        const parser = new ParasolidParser(Buffer.alloc(0));
        expect(parser.parseHeader()).toBeNull();
    });

    it('parses header from a real transmit file', () => {
        if (!hasSamples) return;
        const buf = readFileSync(sampleFiles[0]);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();

        const parser = new ParasolidParser(extraction!.data);
        const header = parser.parseHeader();
        expect(header).not.toBeNull();
        expect(header!.modellerVersion).toBeGreaterThan(0);
        expect(header!.schemaId).toContain('SCH_');
    });

    it('parses named schema metadata from CTC_01', () => {
        if (!ctc01Path) return;
        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const metadata = parser.parseSchemaMetadata();

        expect(metadata).not.toBeNull();
        if (!metadata) return;

        expect(metadata.schemaId).toContain('SCH_');
        expect(metadata.fieldDefinitions.length).toBeGreaterThan(0);
        expect(metadata.namedClasses.length).toBeGreaterThan(0);
        expect(metadata.metadataEndOffset).toBeGreaterThan(metadata.schemaTerminatorOffset);
        expect(metadata.firstSentinelOffset).not.toBeNull();
        expect((metadata.firstSentinelOffset ?? 0)).toBeGreaterThan(metadata.metadataEndOffset);
        expect(metadata.firstEntityHeader).not.toBeNull();
    });

    it('detects the first pre-sentinel entity record across NIST samples', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const metadata = parser.parseSchemaMetadata();

            expect(metadata).not.toBeNull();
            if (!metadata) continue;

            expect(metadata.firstSentinelOffset).not.toBeNull();
            expect(metadata.firstEntityOffset).not.toBeNull();
            expect(metadata.firstEntityHeader).not.toBeNull();
            expect(metadata.firstEntityHeader?.offset).toBe(metadata.firstEntityOffset);
            expect(metadata.firstEntityOffset!).toBeLessThan(metadata.firstSentinelOffset!);
            expect(metadata.firstEntityOffset!).toBeGreaterThanOrEqual(metadata.metadataEndOffset);
        }
    });

    it('uses the decoded metadata boundary for markerless raw scans across NIST samples', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const metadata = parser.parseSchemaMetadata();

            expect(metadata).not.toBeNull();
            if (!metadata) continue;

            const legacyStart = legacyRawScanStart(extraction.data);
            const scanStart = getRawScanStart(parser);
            expect(scanStart).toBe(Math.max(legacyStart, metadata.metadataEndOffset));
            expect(scanStart).toBeGreaterThanOrEqual(metadata.schemaTerminatorOffset);
        }
    });

    it('promotes the raw-scan start when trusted metadata ends after the legacy cutoff', () => {
        const buf = Buffer.alloc(2048);
        buf[900] = 0x5a;

        const parser = new ParasolidParser(buf);
        (parser as unknown as {
            parseSchemaMetadata: () => {
                schemaId: string;
                schemaOffset: number;
                schemaTerminatorOffset: number;
                metadataEndOffset: number;
                firstEntityOffset: number | null;
                firstEntityHeader: null;
                firstSentinelOffset: number | null;
                fieldDefinitions: unknown[];
                namedClasses: unknown[];
            };
        }).parseSchemaMetadata = () => ({
            schemaId: 'SCH_TEST',
            schemaOffset: 0,
            schemaTerminatorOffset: 100,
            metadataEndOffset: 1500,
            firstEntityOffset: null,
            firstEntityHeader: null,
            firstSentinelOffset: null,
            fieldDefinitions: [],
            namedClasses: [],
        });

        expect(getRawScanStart(parser)).toBe(1500);
    });

    it('caps FTC_07 metadata before the first packed body record', () => {
        if (!ftc07Path) return;

        const buf = readFileSync(ftc07Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const metadata = parser.parseSchemaMetadata();

        expect(metadata).not.toBeNull();
        if (!metadata) return;

        expect(metadata.metadataEndOffset).toBe(1678);
        expect(metadata.firstEntityOffset).toBe(1686);
        expect(metadata.firstEntityHeader).toMatchObject({ offset: 1686, format: 'packed', type: 30, id: 16 });
    });

    it('falls back to the legacy raw-scan boundary when schema metadata is unavailable', () => {
        const buf = Buffer.alloc(2048);
        buf[900] = 0x5a;

        const parser = new ParasolidParser(buf);

        expect(parser.parseSchemaMetadata()).toBeNull();
        expect(getRawScanStart(parser)).toBe(901);
    });

    it('parses sentinel-aligned linear records across NIST samples', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const metadata = parser.parseSchemaMetadata();
            const records = parser.parseSentinelAlignedEntities();

            expect(records.length).toBeGreaterThan(0);
            const firstHeaderIsSentinelAdjacent = metadata?.firstSentinelOffset !== null &&
                metadata?.firstSentinelOffset !== undefined &&
                metadata?.firstEntityOffset !== null &&
                metadata.firstSentinelOffset - metadata.firstEntityOffset <= 18;
            if (firstHeaderIsSentinelAdjacent) {
                expect(records.some(record => record.sentinelOffset === metadata.firstSentinelOffset)).toBe(true);
            }
        }
    });

    it('finds both compact and packed sentinel record forms in CTC_01', () => {
        if (!hasSamples) return;
        if (!ctc01Path) return;

        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const records = parser.parseSentinelAlignedEntities();

        expect(records.some(record => record.role === 'embedded-data' && record.header.type === 16)).toBe(true);
        expect(records.some(record => record.role === 'terminator' && record.header.type === 18)).toBe(true);
    });

    it('decodes coedge and gap-point linkage across NIST samples', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const coedges = parser.parseCoedgeRecords();
            const points = parser.parseGapPointRecords();
            const coedgeIds = new Set(coedges.map(record => record.id));
            const pointIds = new Set(points.map(record => record.id));
            const prevResolved = coedges.filter(record => coedgeIds.has(record.prevCoedgeId)).length;
            const nextResolved = coedges.filter(record => coedgeIds.has(record.nextCoedgeId)).length;
            const vertexResolved = coedges.filter(record => pointIds.has(record.vertexPointId)).length;

            expect(coedgeIds.size).toBe(coedges.length);
            expect(pointIds.size).toBe(points.length);

            if (basename(filePath).toLowerCase() === 'nist_ftc_11_asme1_rb_sw1802.sldprt') {
                expect(coedges).toHaveLength(0);
                expect(points).toHaveLength(0);
                continue;
            }

            expect(coedges.length).toBeGreaterThan(0);
            expect(points.length).toBeGreaterThan(0);
            expect(prevResolved).toBe(coedges.length - 1);
            expect(nextResolved).toBe(coedges.length - 1);
            expect(vertexResolved).toBe(points.length);
        }
    });

    it('decodes structural point records across NIST samples', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const coedges = parser.parseCoedgeRecords();
            const points = parser.parsePointRecords();
            const pointIds = new Set(points.map(record => record.id));
            const vertexResolved = coedges.filter(record => pointIds.has(record.vertexPointId)).length;

            expect(pointIds.size).toBe(points.length);
            expect(points.every(record => Number.isFinite(record.position.x))).toBe(true);
            expect(points.every(record => Number.isFinite(record.position.y))).toBe(true);
            expect(points.every(record => Number.isFinite(record.position.z))).toBe(true);

            if (basename(filePath).toLowerCase() === 'nist_ftc_11_asme1_rb_sw1802.sldprt') {
                expect(coedges).toHaveLength(0);
                expect(points).toHaveLength(0);
                continue;
            }

            expect(points.length).toBeGreaterThan(0);
            expect(points.length - vertexResolved).toBeLessThanOrEqual(1);
        }
    });

    it('stabilizes the first decoded CTC_01 coedge and point links', () => {
        if (!ctc01Path) return;

        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const coedges = parser.parseCoedgeRecords();
        const points = parser.parseGapPointRecords();

        expect(coedges.slice(0, 4)).toMatchObject([
            { id: 52, curveLikeId: 59, prevCoedgeId: 14, nextCoedgeId: 60, vertexPointId: 46 },
            { id: 60, curveLikeId: 67, prevCoedgeId: 52, nextCoedgeId: 68, vertexPointId: 69 },
            { id: 68, curveLikeId: 72, prevCoedgeId: 60, nextCoedgeId: 73, vertexPointId: 70 },
            { id: 73, curveLikeId: 75, prevCoedgeId: 68, nextCoedgeId: 76, vertexPointId: 71 },
        ]);
        expect(points.slice(0, 4)).toMatchObject([
            { id: 46, nextCoedgeId: 52, nextPointId: 69, prevPointId: 11 },
            { id: 71, nextCoedgeId: 73, nextPointId: 74, prevPointId: 70 },
            { id: 74, nextCoedgeId: 76, nextPointId: 77, prevPointId: 71 },
            { id: 77, nextCoedgeId: 79, nextPointId: 80, prevPointId: 74 },
        ]);
    });

    it('reconstructs a single ordered coedge chain across NIST samples', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const coedges = parser.parseCoedgeRecords();
            const chain = parser.parseCoedgeChain();

            if (basename(filePath).toLowerCase() === 'nist_ftc_11_asme1_rb_sw1802.sldprt') {
                expect(chain).toBeNull();
                continue;
            }

            expect(chain).not.toBeNull();
            if (!chain) continue;

            expect(chain.orderedCoedges).toHaveLength(coedges.length);
            expect(chain.headCoedgeId).toBe(chain.orderedCoedges[0].id);
            expect(chain.tailCoedgeId).toBe(chain.orderedCoedges[chain.orderedCoedges.length - 1].id);
            expect(chain.terminalNextId).toBe(1);
        }
    });

    it('stabilizes the CTC_01 coedge chain endpoints', () => {
        if (!ctc01Path) return;

        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const chain = parser.parseCoedgeChain();

        expect(chain).not.toBeNull();
        if (!chain) return;

        expect(chain.headCoedgeId).toBe(52);
        expect(chain.tailCoedgeId).toBe(710);
        expect(chain.terminalPrevId).toBe(14);
        expect(chain.terminalNextId).toBe(1);
        expect(chain.orderedCoedges.slice(0, 4).map(record => record.id)).toEqual([52, 60, 68, 73]);
        expect(chain.orderedCoedges.slice(-4).map(record => record.id)).toEqual([701, 704, 707, 710]);
    });

    it('decodes compact type-16 edge records across NIST samples', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const edges = parser.parseEdgeRecords();

            expect(edges.length).toBeGreaterThan(0);
            expect(new Set(edges.map(record => record.id)).size).toBe(edges.length);
        }
    });

    it('reconstructs ordered type-16 components across NIST samples', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const edges = parser.parseEdgeRecords();
            const components = parser.parseEdgeComponents();
            const edgeIds = new Set(edges.map(record => record.id));
            const prevResolved = edges.filter(record => edgeIds.has(record.prevEdgeId)).length;
            const nextResolved = edges.filter(record => edgeIds.has(record.nextEdgeId)).length;
            const totalEdgesInComponents = components.reduce((sum, component) => sum + component.orderedEdges.length, 0);
            const fileName = basename(filePath).toLowerCase();

            expect(totalEdgesInComponents).toBe(edges.length);
            expect(prevResolved).toBe(edges.length - components.length);
            expect(nextResolved).toBe(edges.length - components.length);

            if (fileName === 'nist_ctc_01_asme1_rd_sw1802.sldprt') {
                expect(components).toHaveLength(12);
                continue;
            }

            if (fileName === 'nist_ctc_03_asme1_rc_sw1802.sldprt') {
                expect(components).toHaveLength(4);
                continue;
            }

            expect(components).toHaveLength(1);
            expect(components[0].terminalNextId).toBe(1);
        }
    });

    it('stabilizes the FTC_11 type-16 component chain', () => {
        if (!ftc11Path) return;

        const buf = readFileSync(ftc11Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const edges = parser.parseEdgeRecords();
        const components = parser.parseEdgeComponents();

        expect(edges.map(record => record.id)).toEqual([49, 53, 57, 62, 65]);
        expect(components).toHaveLength(1);
        expect(components[0].headEdgeId).toBe(49);
        expect(components[0].tailEdgeId).toBe(65);
        expect(components[0].terminalPrevId).toBe(13);
        expect(components[0].terminalNextId).toBe(1);
        expect(components[0].orderedEdges.map(record => record.id)).toEqual([49, 53, 57, 62, 65]);
    });

    it('decodes minimal raw face records where sentinel-block face entities exist', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const faces = parser.parseFaceRecords();
            expect(new Set(faces.map(record => record.id)).size).toBe(faces.length);
            expect(faces.every(record => record.dataLength >= 12)).toBe(true);
            expect(faces.every(record => record.geometryLikeId > 0)).toBe(true);
            expect(faces.every(record => record.primary === false)).toBe(true);

            if (faces.length === 0) continue;
            expect(
                faces.some(record =>
                    record.shellId !== null ||
                    record.secondaryRefId !== 1 ||
                    record.coedgeAnchorAId !== null ||
                    record.edgeAnchorAId !== null,
                ),
            ).toBe(true);
        }
    });

    it('stabilizes the first decoded CTC_01 face record prefix', () => {
        if (!ctc01Path) return;

        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const faces = parser.parseFaceRecords();

        expect(faces).toHaveLength(1);
        expect(faces[0]).toMatchObject({
            id: 1915,
            primary: false,
            flags: 1790,
            primaryRefId: 3716,
            geometryLikeId: 1905,
            secondaryRefId: 1,
            shellId: 3716,
            coedgeAnchorAId: 507,
            edgeAnchorAId: 1111,
            coedgeAnchorBId: 213,
            edgeAnchorBId: 1662,
            dataLength: 2063,
        });
    });

    it('captures representative FTC_08 face record prefixes', () => {
        if (!hasSamples) return;
        const targetPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_08_asme1_rc_sw1802.sldprt',
        );
        if (!targetPath) return;

        const buf = readFileSync(targetPath);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const faces = new Map(parser.parseFaceRecords().map(record => [record.id, record]));

        expect(faces.get(4668)).toMatchObject({
            primary: false,
            flags: 9193,
            primaryRefId: 2506,
            geometryLikeId: 4669,
            secondaryRefId: 1,
            shellId: 1005,
            coedgeAnchorAId: 1003,
            edgeAnchorAId: 4616,
            coedgeAnchorBId: 1000,
            edgeAnchorBId: 2504,
            dataLength: 114,
        });
        expect(faces.get(4836)).toMatchObject({
            primary: false,
            flags: 9165,
            primaryRefId: 4832,
            geometryLikeId: 4837,
            secondaryRefId: 1,
            shellId: 1038,
            coedgeAnchorAId: 1036,
            edgeAnchorAId: 4731,
            coedgeAnchorBId: 1039,
            edgeAnchorBId: 4694,
            dataLength: 222,
        });
        expect(faces.get(5016)).toMatchObject({
            primary: false,
            flags: 9517,
            primaryRefId: 4942,
            geometryLikeId: 5017,
            secondaryRefId: 1,
            shellId: 1086,
            coedgeAnchorAId: 1084,
            edgeAnchorAId: 1248,
            coedgeAnchorBId: 1081,
            edgeAnchorBId: 4940,
            dataLength: 114,
        });
    });

    it('decodes the stable 30-69 raw face inline window from longer face payloads', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const records = parser.parseFaceInlineWindowRecords();

            expect(records.every(record => record.faceId > 0)).toBe(true);
            expect(records.every(record => record.wordLength === 20)).toBe(true);
            expect(records.every(record => record.words.length === record.wordLength)).toBe(true);
            expect(records.every(record => record.markerWord === record.words[2])).toBe(true);
            expect(records.every(record => record.inlineTagWord === record.words[3])).toBe(true);

            const fileName = basename(filePath).toLowerCase();
            if (fileName === 'nist_ctc_02_asme1_rc_sw1802.sldprt') {
                expect(records).toHaveLength(3);
            }
            if (fileName === 'nist_ftc_07_asme1_rd_sw1802.sldprt') {
                expect(records).toHaveLength(3);
            }
            if (fileName === 'nist_ftc_08_asme1_rc_sw1802.sldprt') {
                expect(records).toHaveLength(32);
            }
        }
    });

    it('stabilizes representative FTC_08 raw face inline window records', () => {
        if (!hasSamples) return;
        const targetPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_08_asme1_rc_sw1802.sldprt',
        );
        if (!targetPath) return;

        const buf = readFileSync(targetPath);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const records = new Map(parser.parseFaceInlineWindowRecords().map(record => [record.faceId, record]));

        expect(records.get(4668)).toEqual({
            faceId: 4668,
            shellId: 1005,
            wordLength: 20,
            words: [1, 4662, 11008, 4356, 8960, 274, 15378, 14345, 51716, 8451, 59921, 60672, 274, 15149, 17, 2506, 1, 4668, 1059, 1005],
            markerWord: 11008,
            inlineTagWord: 4356,
            hasSelfFaceTail: true,
            hasSelfShellTail: true,
        });
        expect(records.get(5307)).toEqual({
            faceId: 5307,
            shellId: 4419,
            wordLength: 20,
            words: [1, 7503, 11008, 4381, 18944, 276, 47901, 19714, 33538, 33804, 22028, 21248, 285, 19501, 17, 7502, 1, 7504, 637, 649],
            markerWord: 11008,
            inlineTagWord: 4381,
            hasSelfFaceTail: false,
            hasSelfShellTail: false,
        });
        expect(records.get(7640)).toEqual({
            faceId: 7640,
            shellId: 7648,
            wordLength: 20,
            words: [1, 1, 11520, 3869, 57600, 13, 65024, 285, 58387, 797, 58624, 4381, 58368, 285, 57629, 58397, 58368, 285, 58885, 43520],
            markerWord: 11520,
            inlineTagWord: 3869,
            hasSelfFaceTail: false,
            hasSelfShellTail: false,
        });
        expect(records.get(7132)).toEqual({
            faceId: 7132,
            shellId: 308,
            wordLength: 20,
            words: [1, 7185, 11008, 4353, 14080, 283, 56321, 14849, 13313, 13596, 4358, 62464, 284, 4651, 17, 317, 1, 7132, 308, 320],
            markerWord: 11008,
            inlineTagWord: 4353,
            hasSelfFaceTail: true,
            hasSelfShellTail: false,
        });
    });

    it('decodes aligned face-edge hits from raw face payloads', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const faces = parser.parseFaceRecords();
            const hits = parser.parseFaceEdgeHits();
            const faceIds = new Set(faces.map(record => record.id));
            const edgeIds = new Set(parser.parseEdgeRecords().map(record => record.id));
            const anchoredFaces = faces.filter(record => record.edgeAnchorAId !== null).length;

            expect(hits.every(hit => hit.byteOffset % 2 === 0)).toBe(true);
            expect(hits.every(hit => faceIds.has(hit.faceId))).toBe(true);
            expect(hits.every(hit => edgeIds.has(hit.edgeId))).toBe(true);
            expect(hits.length).toBeGreaterThanOrEqual(anchoredFaces);
        }
    });

    it('stabilizes representative CTC_01 face-edge hits and chain positions', () => {
        if (!ctc01Path) return;

        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const hits = parser.parseFaceEdgeHits().filter(hit => hit.faceId === 1915);

        expect(hits.slice(0, 4)).toEqual([
            { faceId: 1915, byteOffset: 28, edgeId: 1111, chainIndex: 0, componentIndex: 10, edgeIndex: 14, linearIndex: 208 },
            { faceId: 1915, byteOffset: 74, edgeId: 1662, chainIndex: 0, componentIndex: 7, edgeIndex: 3, linearIndex: 152 },
            { faceId: 1915, byteOffset: 90, edgeId: 769, chainIndex: 0, componentIndex: 11, edgeIndex: 134, linearIndex: 346 },
            { faceId: 1915, byteOffset: 120, edgeId: 1395, chainIndex: 0, componentIndex: 7, edgeIndex: 0, linearIndex: 149 },
        ]);
    });

    it('captures representative FTC_08 face-edge hit sequences', () => {
        if (!hasSamples) return;
        const targetPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_08_asme1_rc_sw1802.sldprt',
        );
        if (!targetPath) return;

        const buf = readFileSync(targetPath);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const hits = parser.parseFaceEdgeHits();
        const byFace = new Map<number, typeof hits>();
        for (const hit of hits) {
            const bucket = byFace.get(hit.faceId) ?? [];
            bucket.push(hit);
            byFace.set(hit.faceId, bucket);
        }

        expect(byFace.get(4668)?.slice(0, 4)).toEqual([
            { faceId: 4668, byteOffset: 28, edgeId: 4616, chainIndex: 0, componentIndex: 0, edgeIndex: 540, linearIndex: 540 },
            { faceId: 4668, byteOffset: 36, edgeId: 4356, chainIndex: 0, componentIndex: 0, edgeIndex: 349, linearIndex: 349 },
            { faceId: 4668, byteOffset: 74, edgeId: 2504, chainIndex: 0, componentIndex: 0, edgeIndex: 579, linearIndex: 579 },
            { faceId: 4668, byteOffset: 106, edgeId: 4589, chainIndex: 0, componentIndex: 0, edgeIndex: 539, linearIndex: 539 },
        ]);
        expect(byFace.get(6403)?.slice(0, 3)).toEqual([
            { faceId: 6403, byteOffset: 28, edgeId: 3692, chainIndex: 0, componentIndex: 0, edgeIndex: 47, linearIndex: 47 },
            { faceId: 6403, byteOffset: 74, edgeId: 2098, chainIndex: 0, componentIndex: 0, edgeIndex: 489, linearIndex: 489 },
            { faceId: 6403, byteOffset: 106, edgeId: 2098, chainIndex: 0, componentIndex: 0, edgeIndex: 489, linearIndex: 489 },
        ]);
    });

    it('derives stable raw face boundary hints across samples', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const hints = parser.parseRawFaceBoundaryHints();
            expect(new Set(hints.map(hint => hint.faceId)).size).toBe(hints.length);
            expect(hints.every(hint => hint.primarySize >= 3)).toBe(true);
            expect(hints.every(hint => hint.collapsedSize === null || hint.collapsedSize >= 3)).toBe(true);
            expect(hints.every(hint => hint.edgeAnchorCount >= 0 && hint.edgeAnchorCount <= 2)).toBe(true);
            expect(hints.every(hint => hint.edgeAnchorIds.length === hint.edgeAnchorCount)).toBe(true);
            expect(hints.every(hint => hint.coedgeAnchorIds.length <= 2)).toBe(true);
            expect(hints.every(hint => hint.chainCount >= 0)).toBe(true);
            expect(hints.every(hint => hint.segmentCount >= 0)).toBe(true);
            expect(hints.every(hint => hint.maxSegmentLength >= 0)).toBe(true);
            expect(hints.every(hint => hint.maxChainSpan === null || hint.maxChainSpan >= 1)).toBe(true);
        }
    });

    it('stabilizes representative raw face boundary hints', () => {
        if (!hasSamples) return;

        const ftc09Path = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_09_asme1_rd_sw1802.sldprt',
        );
        if (!ftc09Path || !ctc02Path) return;

        const ftc09Extraction = SldprtContainerParser.extractParasolid(readFileSync(ftc09Path));
        expect(ftc09Extraction).not.toBeNull();
        if (!ftc09Extraction) return;

        const ctc02Extraction = SldprtContainerParser.extractParasolid(readFileSync(ctc02Path));
        expect(ctc02Extraction).not.toBeNull();
        if (!ctc02Extraction) return;

        const ftc09Hints = new Map(new ParasolidParser(ftc09Extraction.data).parseRawFaceBoundaryHints().map(hint => [hint.faceId, hint]));
        const ctc02Hints = new Map(new ParasolidParser(ctc02Extraction.data).parseRawFaceBoundaryHints().map(hint => [hint.faceId, hint]));

        expect(ftc09Hints.get(1464)).toEqual({
            faceId: 1464,
            primarySize: 3,
            collapsedSize: 3,
            edgeAnchorCount: 1,
            edgeAnchorIds: [1114],
            coedgeAnchorIds: [256],
            repeatedEdgeIds: [],
            resolvedSurfaceType: 'cylinder',
            chainCount: 1,
            segmentCount: 3,
            maxSegmentLength: 1,
            maxChainSpan: 7,
        });
        expect(ctc02Hints.get(7547)).toEqual({
            faceId: 7547,
            primarySize: 8,
            collapsedSize: 5,
            edgeAnchorCount: 2,
            edgeAnchorIds: [7211, 7418],
            coedgeAnchorIds: [366, 375],
            repeatedEdgeIds: [7215, 7416, 7418],
            resolvedSurfaceType: null,
            chainCount: 1,
            segmentCount: 5,
            maxSegmentLength: 4,
            maxChainSpan: 305,
        });
    });

    it('decodes inline type-0x11 container links from shell payloads', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const links = parser.parseShellInlineContainerLinks();

            expect(links.every(link => link.shellId > 0)).toBe(true);
            expect(links.every(link => link.segmentIndex >= 0)).toBe(true);
            expect(links.every(link => link.linkedContainerId > 0)).toBe(true);

            const fileName = basename(filePath).toLowerCase();
            if (fileName === 'nist_ftc_07_asme1_rd_sw1802.sldprt') {
                expect(links).toHaveLength(64);
            }
            if (fileName === 'nist_ftc_08_asme1_rc_sw1802.sldprt') {
                expect(links).toHaveLength(58);
            }
        }
    });

    it('stabilizes representative FTC_07 and FTC_08 inline type-0x11 container links', () => {
        if (!hasSamples) return;

        const ftc07ShellPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_07_asme1_rd_sw1802.sldprt',
        );
        const ftc08ShellPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_08_asme1_rc_sw1802.sldprt',
        );
        if (!ftc07ShellPath || !ftc08ShellPath) return;

        const ftc07Extraction = SldprtContainerParser.extractParasolid(readFileSync(ftc07ShellPath));
        expect(ftc07Extraction).not.toBeNull();
        if (!ftc07Extraction) return;

        const ftc08Extraction = SldprtContainerParser.extractParasolid(readFileSync(ftc08ShellPath));
        expect(ftc08Extraction).not.toBeNull();
        if (!ftc08Extraction) return;

        const ftc07Links = new ParasolidParser(ftc07Extraction.data).parseShellInlineContainerLinks();
        const ftc08Links = new ParasolidParser(ftc08Extraction.data).parseShellInlineContainerLinks();

        expect(ftc07Links.slice(0, 6)).toEqual([
            { shellId: 2606, segmentIndex: 5, linkedContainerId: 2614 },
            { shellId: 2641, segmentIndex: 5, linkedContainerId: 435 },
            { shellId: 2641, segmentIndex: 11, linkedContainerId: 2716 },
            { shellId: 2727, segmentIndex: 7, linkedContainerId: 2740 },
            { shellId: 2769, segmentIndex: 5, linkedContainerId: 2773 },
            { shellId: 6024, segmentIndex: 5, linkedContainerId: 6031 },
        ]);
        expect(ftc08Links.slice(0, 6)).toEqual([
            { shellId: 1137, segmentIndex: 3, linkedContainerId: 1139 },
            { shellId: 203, segmentIndex: 9, linkedContainerId: 3925 },
            { shellId: 3976, segmentIndex: 5, linkedContainerId: 3984 },
            { shellId: 4572, segmentIndex: 9, linkedContainerId: 1047 },
            { shellId: 4806, segmentIndex: 3, linkedContainerId: 1017 },
            { shellId: 4814, segmentIndex: 3, linkedContainerId: 972 },
        ]);
    });

    it('summarizes inline type-0x11 container graphs', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const graph = parser.parseShellInlineContainerGraph();

            expect(new Set(graph.nodeIds).size).toBe(graph.nodeIds.length);
            expect(graph.rootIds.every(id => graph.nodeIds.includes(id))).toBe(true);
            expect(graph.internalLinks.every(link => graph.nodeIds.includes(link.shellId))).toBe(true);
            expect(graph.internalLinks.every(link => graph.nodeIds.includes(link.linkedContainerId))).toBe(true);
            expect(graph.externalLinks.every(link => graph.nodeIds.includes(link.shellId))).toBe(true);
        }
    });

    it('stabilizes representative FTC_07 and FTC_08 inline type-0x11 container graph summaries', () => {
        if (!hasSamples) return;

        const ftc07ShellPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_07_asme1_rd_sw1802.sldprt',
        );
        const ftc08ShellPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_08_asme1_rc_sw1802.sldprt',
        );
        if (!ftc07ShellPath || !ftc08ShellPath) return;

        const ftc07Extraction = SldprtContainerParser.extractParasolid(readFileSync(ftc07ShellPath));
        expect(ftc07Extraction).not.toBeNull();
        if (!ftc07Extraction) return;

        const ftc08Extraction = SldprtContainerParser.extractParasolid(readFileSync(ftc08ShellPath));
        expect(ftc08Extraction).not.toBeNull();
        if (!ftc08Extraction) return;

        const ftc07Graph = new ParasolidParser(ftc07Extraction.data).parseShellInlineContainerGraph();
        const ftc08Graph = new ParasolidParser(ftc08Extraction.data).parseShellInlineContainerGraph();

        expect(ftc07Graph.nodeIds).toHaveLength(67);
        expect(ftc07Graph.rootIds).toHaveLength(67);
        expect(ftc07Graph.internalLinks).toHaveLength(0);
        expect(ftc07Graph.externalLinks).toHaveLength(64);

        expect(ftc08Graph.nodeIds).toHaveLength(200);
        expect(ftc08Graph.rootIds).toHaveLength(200);
        expect(ftc08Graph.internalLinks).toHaveLength(0);
        expect(ftc08Graph.externalLinks).toHaveLength(58);
    });

    it('decodes inline face-like records from shell payloads', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const records = parser.parseShellInlineFaceRecords();

            expect(records.every(record => record.shellId > 0)).toBe(true);
            expect(records.every(record => record.segmentIndex >= 0)).toBe(true);
            expect(records.every(record => record.inlineId >= 0 && record.inlineId <= 255)).toBe(true);
            expect(records.every(record => record.wordLength >= 1)).toBe(true);
            expect(records.every(record => record.refs.length === record.wordLength - 1)).toBe(true);

            const fileName = basename(filePath).toLowerCase();
            if (fileName === 'nist_ftc_07_asme1_rd_sw1802.sldprt') {
                expect(records).toHaveLength(32);
            }
            if (fileName === 'nist_ftc_08_asme1_rc_sw1802.sldprt') {
                expect(records).toHaveLength(65);
            }
        }
    });

    it('stabilizes representative FTC_07 and FTC_08 inline face-like shell records', () => {
        if (!hasSamples) return;

        const ftc07ShellPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_07_asme1_rd_sw1802.sldprt',
        );
        const ftc08ShellPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_08_asme1_rc_sw1802.sldprt',
        );
        if (!ftc07ShellPath || !ftc08ShellPath) return;

        const ftc07Extraction = SldprtContainerParser.extractParasolid(readFileSync(ftc07ShellPath));
        expect(ftc07Extraction).not.toBeNull();
        if (!ftc07Extraction) return;

        const ftc08Extraction = SldprtContainerParser.extractParasolid(readFileSync(ftc08ShellPath));
        expect(ftc08Extraction).not.toBeNull();
        if (!ftc08Extraction) return;

        const ftc07Records = new ParasolidParser(ftc07Extraction.data).parseShellInlineFaceRecords();
        const ftc08Records = new ParasolidParser(ftc08Extraction.data).parseShellInlineFaceRecords();

        expect(ftc07Records.slice(0, 6)).toEqual([
            { shellId: 7070, segmentIndex: 6, inlineId: 240, wordLength: 6, refs: [1726, 7073, 823, 834, 1588] },
            { shellId: 7070, segmentIndex: 8, inlineId: 240, wordLength: 6, refs: [7076, 7075, 841, 7077, 1724] },
            { shellId: 7070, segmentIndex: 20, inlineId: 221, wordLength: 6, refs: [7085, 7082, 823, 1726, 1724] },
            { shellId: 7070, segmentIndex: 22, inlineId: 221, wordLength: 6, refs: [1732, 7077, 826, 825, 1586] },
            { shellId: 7070, segmentIndex: 26, inlineId: 209, wordLength: 6, refs: [7089, 7086, 829, 828, 1584] },
            { shellId: 7070, segmentIndex: 28, inlineId: 209, wordLength: 6, refs: [7088, 7087, 811, 1728, 1727] },
        ]);

        expect(ftc08Records[0]).toEqual({
            shellId: 95,
            segmentIndex: 0,
            inlineId: 15,
            wordLength: 6,
            refs: [92, 3856, 93, 3859, 2560],
        });
        expect(ftc08Records[1].shellId).toBe(95);
        expect(ftc08Records[1].segmentIndex).toBe(1);
        expect(ftc08Records[1].inlineId).toBe(20);
        expect(ftc08Records[1].wordLength).toBe(23);
        expect(ftc08Records[1].refs.slice(0, 5)).toEqual([11008, 3855, 3840, 32, 62208]);
        expect(ftc08Records[2]).toEqual({
            shellId: 95,
            segmentIndex: 2,
            inlineId: 15,
            wordLength: 6,
            refs: [95, 98, 99, 3858, 3583],
        });
        expect(ftc08Records[3].shellId).toBe(95);
        expect(ftc08Records[3].segmentIndex).toBe(3);
        expect(ftc08Records[3].inlineId).toBe(19);
        expect(ftc08Records[3].wordLength).toBe(15);
        expect(ftc08Records[3].refs.slice(0, 5)).toEqual([11520, 4367, 4864, 271, 5903]);
        expect(ftc08Records[4]).toEqual({
            shellId: 95,
            segmentIndex: 4,
            inlineId: 23,
            wordLength: 6,
            refs: [3859, 3829, 93, 3865, 2189],
        });
        expect(ftc08Records[5].shellId).toBe(95);
        expect(ftc08Records[5].segmentIndex).toBe(5);
        expect(ftc08Records[5].inlineId).toBe(26);
        expect(ftc08Records[5].wordLength).toBe(23);
        expect(ftc08Records[5].refs.slice(0, 5)).toEqual([11520, 3855, 5888, 33, 22784]);
    });

    it('decodes stable short inline face anchor records from shell payloads', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const records = parser.parseShellInlineFaceAnchorRecords();

            expect(records.every(record => record.shellId > 0)).toBe(true);
            expect(records.every(record => record.segmentIndex >= 0)).toBe(true);
            expect(records.every(record => record.inlineId >= 0 && record.inlineId <= 255)).toBe(true);
            expect(records.every(record => record.coedgeAnchorId > 0)).toBe(true);
            expect(records.every(record => record.edgeAnchorId > 0)).toBe(true);

            const fileName = basename(filePath).toLowerCase();
            if (fileName === 'nist_ctc_02_asme1_rc_sw1802.sldprt') {
                expect(records).toHaveLength(33);
            }
            if (fileName === 'nist_ftc_07_asme1_rd_sw1802.sldprt') {
                expect(records).toHaveLength(32);
            }
            if (fileName === 'nist_ftc_08_asme1_rc_sw1802.sldprt') {
                expect(records).toHaveLength(33);
            }
        }
    });

    it('stabilizes representative FTC_07 and FTC_08 short inline face anchor records', () => {
        if (!hasSamples) return;

        const ftc07ShellPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_07_asme1_rd_sw1802.sldprt',
        );
        const ftc08ShellPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_08_asme1_rc_sw1802.sldprt',
        );
        if (!ftc07ShellPath || !ftc08ShellPath) return;

        const ftc07Extraction = SldprtContainerParser.extractParasolid(readFileSync(ftc07ShellPath));
        expect(ftc07Extraction).not.toBeNull();
        if (!ftc07Extraction) return;

        const ftc08Extraction = SldprtContainerParser.extractParasolid(readFileSync(ftc08ShellPath));
        expect(ftc08Extraction).not.toBeNull();
        if (!ftc08Extraction) return;

        const ftc07Records = new ParasolidParser(ftc07Extraction.data).parseShellInlineFaceAnchorRecords();
        const ftc08Records = new ParasolidParser(ftc08Extraction.data).parseShellInlineFaceAnchorRecords();

        expect(ftc07Records.slice(0, 6)).toEqual([
            { shellId: 7070, segmentIndex: 6, inlineId: 240, refAId: 1726, refBId: 7073, coedgeAnchorId: 823, refCId: 834, edgeAnchorId: 1588 },
            { shellId: 7070, segmentIndex: 8, inlineId: 240, refAId: 7076, refBId: 7075, coedgeAnchorId: 841, refCId: 7077, edgeAnchorId: 1724 },
            { shellId: 7070, segmentIndex: 20, inlineId: 221, refAId: 7085, refBId: 7082, coedgeAnchorId: 823, refCId: 1726, edgeAnchorId: 1724 },
            { shellId: 7070, segmentIndex: 22, inlineId: 221, refAId: 1732, refBId: 7077, coedgeAnchorId: 826, refCId: 825, edgeAnchorId: 1586 },
            { shellId: 7070, segmentIndex: 26, inlineId: 209, refAId: 7089, refBId: 7086, coedgeAnchorId: 829, refCId: 828, edgeAnchorId: 1584 },
            { shellId: 7070, segmentIndex: 28, inlineId: 209, refAId: 7088, refBId: 7087, coedgeAnchorId: 811, refCId: 1728, edgeAnchorId: 1727 },
        ]);
        expect(ftc08Records.slice(0, 6)).toEqual([
            { shellId: 95, segmentIndex: 0, inlineId: 15, refAId: 92, refBId: 3856, coedgeAnchorId: 93, refCId: 3859, edgeAnchorId: 2560 },
            { shellId: 95, segmentIndex: 2, inlineId: 15, refAId: 95, refBId: 98, coedgeAnchorId: 99, refCId: 3858, edgeAnchorId: 3583 },
            { shellId: 95, segmentIndex: 4, inlineId: 23, refAId: 3859, refBId: 3829, coedgeAnchorId: 93, refCId: 3865, edgeAnchorId: 2189 },
            { shellId: 95, segmentIndex: 6, inlineId: 29, refAId: 2188, refBId: 3866, coedgeAnchorId: 105, refCId: 3860, edgeAnchorId: 2189 },
            { shellId: 3866, segmentIndex: 0, inlineId: 29, refAId: 3865, refBId: 2188, coedgeAnchorId: 93, refCId: 3871, edgeAnchorId: 2205 },
            { shellId: 3866, segmentIndex: 2, inlineId: 33, refAId: 3874, refBId: 3862, coedgeAnchorId: 168, refCId: 3866, edgeAnchorId: 2205 },
        ]);
    });

    it('adds one conservative unmatched shell-inline boundary target for FTC_07', () => {
        if (!hasSamples || !ftc07Path) return;

        const extraction = SldprtContainerParser.extractParasolid(readFileSync(ftc07Path));
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const points = parser.extractCoordinates();
        const vertices = points.map((point, index) => ({
            id: index + 1,
            position: {
                x: point.x * 1000,
                y: point.y * 1000,
                z: point.z * 1000,
            },
        }));

        const extractedSurfaces = parser.extractSurfaces();
        const validatedSurfaces = [];
        for (const surface of extractedSurfaces) {
            if (surface.surfaceType !== 'plane') {
                validatedSurfaces.push(surface);
                continue;
            }

            const params = surface.params as { origin: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number } };
            const coplanarVertices = [];
            for (const vertex of vertices) {
                const dx = vertex.position.x - params.origin.x;
                const dy = vertex.position.y - params.origin.y;
                const dz = vertex.position.z - params.origin.z;
                const distance = Math.abs(dx * params.normal.x + dy * params.normal.y + dz * params.normal.z);
                if (distance < 0.5) coplanarVertices.push(vertex.position);
            }
            if (coplanarVertices.length < 3) continue;

            const ratio = (ParasolidParser as unknown as {
                computeEigenvalueRatio: (pointsArg: unknown[], normalArg: unknown) => number;
            }).computeEigenvalueRatio(coplanarVertices, params.normal);
            if (ratio <= 2.5) validatedSurfaces.push(surface);
        }

        const inferredPlanes = (parser as unknown as {
            inferPlanesFromVertices: (verticesArg: unknown[], surfacesArg: unknown[]) => unknown[];
        }).inferPlanesFromVertices(
            (ParasolidParser as unknown as { filterOutlierVertices: (verticesArg: unknown[]) => unknown[] }).filterOutlierVertices(vertices),
            validatedSurfaces,
        );
        const mergedSurfaces = (ParasolidParser as unknown as {
            recoverAxisymmetricWasherSurfaces: (surfacesArg: unknown[], verticesArg: unknown[]) => unknown[];
        }).recoverAxisymmetricWasherSurfaces([...validatedSurfaces, ...inferredPlanes], vertices);
        const apexCones = (parser as unknown as {
            inferApexConesFromCylinderPairs: (surfacesArg: unknown[], verticesArg: unknown[]) => unknown[];
        }).inferApexConesFromCylinderPairs(mergedSurfaces, vertices);
        const directDrillTipCones = (parser as unknown as {
            inferDrillTipConesFromRawCylinderSections: (surfacesArg: unknown[], verticesArg: unknown[], apexArg: unknown[]) => unknown[];
        }).inferDrillTipConesFromRawCylinderSections(validatedSurfaces, vertices, apexCones);
        const halfRadiusDrillTipCones = (parser as unknown as {
            inferHalfRadiusDrillTipConesFromRawCylinderSections: (surfacesArg: unknown[], verticesArg: unknown[]) => unknown[];
        }).inferHalfRadiusDrillTipConesFromRawCylinderSections(validatedSurfaces, vertices);
        const repeatedCenterDrillTipCones = (parser as unknown as {
            inferRepeatedCenterCylinderDrillTipCones: (surfacesArg: unknown[], verticesArg: unknown[], halfArg: unknown[]) => unknown[];
        }).inferRepeatedCenterCylinderDrillTipCones(validatedSurfaces, vertices, halfRadiusDrillTipCones);
        const surfaces = (parser as unknown as {
            deduplicateSurfaces: (surfacesArg: unknown[]) => Array<{ id: number }>;
        }).deduplicateSurfaces([
            ...mergedSurfaces,
            ...apexCones,
            ...directDrillTipCones,
            ...halfRadiusDrillTipCones,
            ...repeatedCenterDrillTipCones,
        ]);
        surfaces.forEach((surface, index) => {
            surface.id = index + 1;
        });

        const vertexSurfaceMap = (parser as unknown as {
            associateVertices: (surfacesArg: unknown[], verticesArg: unknown[]) => Map<number, number[]>;
        }).associateVertices(surfaces, vertices);
        const hints = parser.parseRawFaceBoundaryHints();
        const targets = (parser as unknown as {
            planRawFaceBoundaryTargets: (
                surfacesArg: unknown[],
                verticesArg: unknown[],
                vertexSurfaceMapArg: Map<number, number[]>,
                hintsArg: unknown[],
            ) => Map<string, { rawFaceId: number }>;
        }).planRawFaceBoundaryTargets(surfaces, vertices, vertexSurfaceMap, hints);

        const syntheticEntries = [...targets.entries()].filter(([, target]) => target.rawFaceId < 0);
        expect(syntheticEntries).toHaveLength(1);
        expect(syntheticEntries[0]?.[0]).toBe('cylinder:25:0');
        expect(syntheticEntries[0]?.[1].rawFaceId).toBeLessThan(0);
        expect(targets).toHaveProperty('size', 4);
    });

    it('prefers candidates that contain the explicit raw face edge anchors', () => {
        const scoreRawFaceBoundaryCandidate = (ParasolidParser as unknown as {
            scoreRawFaceBoundaryCandidate: (hint: unknown, candidate: unknown) => { score: number } | null;
        }).scoreRawFaceBoundaryCandidate;

        const hint = {
            faceId: 1,
            primarySize: 4,
            collapsedSize: 4,
            edgeAnchorCount: 2,
            edgeAnchorIds: [101, 202],
            coedgeAnchorIds: [],
            repeatedEdgeIds: [],
            resolvedSurfaceType: null,
            chainCount: 1,
            segmentCount: 4,
            maxSegmentLength: 1,
            maxChainSpan: 20,
        };
        const matchingCandidate = {
            key: 'plane:1:0',
            surfaceType: 'plane',
            outerSize: 4,
            totalSize: 4,
            holeCount: 0,
            mappedEdgeCount: 4,
            mappedEdgeIds: [101, 202, 303, 404],
            mappedCoedgeIds: [],
            chainCount: 1,
            segmentCount: 4,
            maxSegmentLength: 1,
            maxChainSpan: 20,
            matched: false,
        };
        const nonMatchingCandidate = {
            key: 'plane:2:0',
            surfaceType: 'plane',
            outerSize: 4,
            totalSize: 4,
            holeCount: 0,
            mappedEdgeCount: 4,
            mappedEdgeIds: [303, 404, 505, 606],
            mappedCoedgeIds: [],
            chainCount: 1,
            segmentCount: 4,
            maxSegmentLength: 1,
            maxChainSpan: 20,
            matched: false,
        };

        const matchingScore = scoreRawFaceBoundaryCandidate(hint, matchingCandidate);
        const nonMatchingScore = scoreRawFaceBoundaryCandidate(hint, nonMatchingCandidate);

        expect(matchingScore).not.toBeNull();
        expect(nonMatchingScore).not.toBeNull();
        expect((matchingScore?.score ?? Infinity)).toBeLessThan(nonMatchingScore?.score ?? -Infinity);
    });

    it('prefers candidates that contain the explicit raw face coedge anchors when edge anchors cannot help', () => {
        const scoreRawFaceBoundaryCandidate = (ParasolidParser as unknown as {
            scoreRawFaceBoundaryCandidate: (hint: unknown, candidate: unknown) => { score: number } | null;
        }).scoreRawFaceBoundaryCandidate;

        const hint = {
            faceId: 2,
            primarySize: 6,
            collapsedSize: 5,
            edgeAnchorCount: 0,
            edgeAnchorIds: [],
            coedgeAnchorIds: [11, 22],
            repeatedEdgeIds: [],
            resolvedSurfaceType: null,
            chainCount: 1,
            segmentCount: 5,
            maxSegmentLength: 2,
            maxChainSpan: 90,
        };
        const matchingCandidate = {
            key: 'plane:3:0',
            surfaceType: 'plane',
            outerSize: 6,
            totalSize: 6,
            holeCount: 0,
            mappedEdgeCount: 0,
            mappedEdgeIds: [],
            mappedCoedgeIds: [11, 22, 33],
            chainCount: 0,
            segmentCount: 0,
            maxSegmentLength: 0,
            maxChainSpan: null,
            matched: false,
        };
        const nonMatchingCandidate = {
            key: 'plane:4:0',
            surfaceType: 'plane',
            outerSize: 6,
            totalSize: 6,
            holeCount: 0,
            mappedEdgeCount: 0,
            mappedEdgeIds: [],
            mappedCoedgeIds: [33, 44, 55],
            chainCount: 0,
            segmentCount: 0,
            maxSegmentLength: 0,
            maxChainSpan: null,
            matched: false,
        };

        const matchingScore = scoreRawFaceBoundaryCandidate(hint, matchingCandidate);
        const nonMatchingScore = scoreRawFaceBoundaryCandidate(hint, nonMatchingCandidate);

        expect(matchingScore).not.toBeNull();
        expect(nonMatchingScore).not.toBeNull();
        expect((matchingScore?.score ?? Infinity)).toBeLessThan(nonMatchingScore?.score ?? -Infinity);
    });

    it('penalizes edge-anchored candidates that recover no mapped edges', () => {
        const scoreRawFaceBoundaryCandidate = (ParasolidParser as unknown as {
            scoreRawFaceBoundaryCandidate: (hint: unknown, candidate: unknown) => { score: number } | null;
        }).scoreRawFaceBoundaryCandidate;

        const hint = {
            faceId: 3,
            primarySize: 6,
            collapsedSize: 5,
            edgeAnchorCount: 2,
            edgeAnchorIds: [101, 202],
            coedgeAnchorIds: [11, 22],
            repeatedEdgeIds: [],
            resolvedSurfaceType: null,
            chainCount: 1,
            segmentCount: 5,
            maxSegmentLength: 2,
            maxChainSpan: 90,
        };
        const coveredCandidate = {
            key: 'plane:5:0',
            surfaceType: 'plane',
            outerSize: 6,
            totalSize: 6,
            holeCount: 0,
            mappedEdgeCount: 2,
            mappedEdgeIds: [303, 404],
            mappedCoedgeIds: [33, 44, 55],
            chainCount: 1,
            segmentCount: 5,
            maxSegmentLength: 2,
            maxChainSpan: 90,
            matched: false,
        };
        const uncoveredCandidate = {
            key: 'plane:6:0',
            surfaceType: 'plane',
            outerSize: 6,
            totalSize: 6,
            holeCount: 0,
            mappedEdgeCount: 0,
            mappedEdgeIds: [],
            mappedCoedgeIds: [33, 44, 55],
            chainCount: 1,
            segmentCount: 5,
            maxSegmentLength: 2,
            maxChainSpan: 90,
            matched: false,
        };

        const coveredScore = scoreRawFaceBoundaryCandidate(hint, coveredCandidate);
        const uncoveredScore = scoreRawFaceBoundaryCandidate(hint, uncoveredCandidate);

        expect(coveredScore).not.toBeNull();
        expect(uncoveredScore).not.toBeNull();
        expect((coveredScore?.score ?? Infinity)).toBeLessThan(uncoveredScore?.score ?? -Infinity);
    });

    it('uses repeated non-anchor raw hits to break duplicate-anchor ties', () => {
        const scoreRawFaceBoundaryCandidate = (ParasolidParser as unknown as {
            scoreRawFaceBoundaryCandidate: (hint: unknown, candidate: unknown) => { score: number } | null;
        }).scoreRawFaceBoundaryCandidate;

        const hint = {
            faceId: 4,
            primarySize: 4,
            collapsedSize: 4,
            edgeAnchorCount: 2,
            edgeAnchorIds: [101, 101],
            coedgeAnchorIds: [11, 12],
            repeatedEdgeIds: [101, 202],
            resolvedSurfaceType: null,
            chainCount: 1,
            segmentCount: 4,
            maxSegmentLength: 2,
            maxChainSpan: 60,
        };
        const supportingCandidate = {
            key: 'cylinder:7:0',
            surfaceType: 'cylinder',
            outerSize: 4,
            totalSize: 4,
            holeCount: 0,
            mappedEdgeCount: 3,
            mappedEdgeIds: [202, 303, 404],
            mappedCoedgeIds: [11, 21, 31, 41],
            chainCount: 1,
            segmentCount: 2,
            maxSegmentLength: 2,
            maxChainSpan: 60,
            matched: false,
        };
        const unsupportedCandidate = {
            key: 'cylinder:8:0',
            surfaceType: 'cylinder',
            outerSize: 4,
            totalSize: 4,
            holeCount: 0,
            mappedEdgeCount: 3,
            mappedEdgeIds: [203, 304, 405],
            mappedCoedgeIds: [12, 22, 32, 42],
            chainCount: 1,
            segmentCount: 2,
            maxSegmentLength: 2,
            maxChainSpan: 60,
            matched: false,
        };

        const supportingScore = scoreRawFaceBoundaryCandidate(hint, supportingCandidate);
        const unsupportedScore = scoreRawFaceBoundaryCandidate(hint, unsupportedCandidate);

        expect(supportingScore).not.toBeNull();
        expect(unsupportedScore).not.toBeNull();
        expect((supportingScore?.score ?? Infinity)).toBeLessThan(unsupportedScore?.score ?? -Infinity);
    });

    it('allows a tiny +1 candidate when it recovers explicit anchor evidence', () => {
        const scoreRawFaceBoundaryCandidate = (ParasolidParser as unknown as {
            scoreRawFaceBoundaryCandidate: (hint: unknown, candidate: unknown) => { score: number } | null;
        }).scoreRawFaceBoundaryCandidate;

        const hint = {
            faceId: 5,
            primarySize: 3,
            collapsedSize: 3,
            edgeAnchorCount: 2,
            edgeAnchorIds: [101, 202],
            coedgeAnchorIds: [11, 22],
            repeatedEdgeIds: [],
            resolvedSurfaceType: null,
            chainCount: 1,
            segmentCount: 3,
            maxSegmentLength: 1,
            maxChainSpan: 30,
        };
        const exactCandidate = {
            key: 'plane:9:0',
            surfaceType: 'plane',
            outerSize: 3,
            totalSize: 3,
            holeCount: 0,
            mappedEdgeCount: 2,
            mappedEdgeIds: [303, 404],
            mappedCoedgeIds: [33, 44, 55],
            chainCount: 1,
            segmentCount: 2,
            maxSegmentLength: 1,
            maxChainSpan: 60,
            matched: false,
        };
        const nearCandidate = {
            key: 'cylinder:10:0',
            surfaceType: 'cylinder',
            outerSize: 4,
            totalSize: 4,
            holeCount: 0,
            mappedEdgeCount: 4,
            mappedEdgeIds: [101, 303, 404, 505],
            mappedCoedgeIds: [11, 44, 55, 66],
            chainCount: 1,
            segmentCount: 3,
            maxSegmentLength: 1,
            maxChainSpan: 15,
            matched: false,
        };

        const exactScore = scoreRawFaceBoundaryCandidate(hint, exactCandidate);
        const nearScore = scoreRawFaceBoundaryCandidate(hint, nearCandidate);

        expect(exactScore).not.toBeNull();
        expect(nearScore).not.toBeNull();
        expect((nearScore?.score ?? Infinity)).toBeLessThan(exactScore?.score ?? -Infinity);
    });

    it('keeps small low-support planar holes but rejects large low-support ones', () => {
        const parser = new ParasolidParser(Buffer.alloc(0));
        const collectPlaneHoleCandidates = (parser as unknown as {
            collectPlaneHoleCandidates: (
                origin: { x: number; y: number; z: number },
                normal: { x: number; y: number; z: number },
                boundaryPts: Array<{ u: number; v: number; idx: number }>,
                cylSurfaces: Array<{
                    id: number;
                    surfaceType: string;
                    params: {
                        origin: { x: number; y: number; z: number };
                        axis: { x: number; y: number; z: number };
                        radius: number;
                    };
                }>,
                vertices: Array<{ id: number; position: { x: number; y: number; z: number } }>,
                vertexSurfaceMap: Map<number, number[]>,
            ) => Array<{ radius: number; support: number }>;
        }).collectPlaneHoleCandidates.bind(parser);

        const origin = { x: 0, y: 0, z: 0 };
        const normal = { x: 0, y: 0, z: 1 };
        const boundaryPts = [
            { u: -30, v: -30, idx: 0 },
            { u: 30, v: -30, idx: 1 },
            { u: 30, v: 30, idx: 2 },
            { u: -30, v: 30, idx: 3 },
        ];
        const cylSurfaces = [
            {
                id: 1,
                surfaceType: 'cylinder',
                params: { origin: { x: -10, y: 0, z: -1 }, axis: { x: 0, y: 0, z: 1 }, radius: 5 },
            },
            {
                id: 2,
                surfaceType: 'cylinder',
                params: { origin: { x: 0, y: 0, z: -1 }, axis: { x: 0, y: 0, z: 1 }, radius: 9 },
            },
            {
                id: 3,
                surfaceType: 'cylinder',
                params: { origin: { x: 10, y: 0, z: -1 }, axis: { x: 0, y: 0, z: 1 }, radius: 9 },
            },
        ];
        const vertices = [
            { id: 1, position: { x: -10, y: 0, z: -1 } },
            { id: 2, position: { x: -10, y: 0, z: 0 } },
            { id: 3, position: { x: -10, y: 0, z: 1 } },
            { id: 4, position: { x: 0, y: 0, z: -1 } },
            { id: 5, position: { x: 0, y: 0, z: 0 } },
            { id: 6, position: { x: 0, y: 0, z: 1 } },
            { id: 7, position: { x: 10, y: 0, z: -2 } },
            { id: 8, position: { x: 10, y: 0, z: -1 } },
            { id: 9, position: { x: 10, y: 0, z: 0 } },
            { id: 10, position: { x: 10, y: 0, z: 1 } },
        ];
        const vertexSurfaceMap = new Map<number, number[]>([
            [1, [0, 1, 2]],
            [2, [3, 4, 5]],
            [3, [6, 7, 8, 9]],
        ]);

        const candidates = collectPlaneHoleCandidates(origin, normal, boundaryPts, cylSurfaces, vertices, vertexSurfaceMap);
        const radii = candidates.map((candidate) => candidate.radius).sort((left, right) => left - right);

        expect(radii).toEqual([5, 9]);
        expect(candidates.find((candidate) => candidate.radius === 5)?.support).toBe(3);
        expect(candidates.find((candidate) => candidate.radius === 9)?.support).toBe(4);
    });

    it('reconstructs ordered type-16 component chains across NIST samples', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const components = parser.parseEdgeComponents();
            const chains = parser.parseEdgeComponentChains();
            const totalComponentsInChains = chains.reduce((sum, chain) => sum + chain.orderedComponents.length, 0);
            const fileName = basename(filePath).toLowerCase();

            expect(totalComponentsInChains).toBe(components.length);

            if (fileName === 'nist_ctc_01_asme1_rd_sw1802.sldprt') {
                expect(chains).toHaveLength(1);
                expect(chains[0].orderedComponents).toHaveLength(12);
                expect(chains[0].terminalPrevId).toBe(13);
                expect(chains[0].terminalNextId).toBe(1);
                continue;
            }

            if (fileName === 'nist_ctc_03_asme1_rc_sw1802.sldprt') {
                expect(chains).toHaveLength(4);
                expect(chains.every(chain => chain.orderedComponents.length === 1)).toBe(true);
                continue;
            }

            expect(chains).toHaveLength(1);
            expect(chains[0].orderedComponents).toHaveLength(1);
        }
    });

    it('stabilizes the CTC_01 type-16 component chain order', () => {
        if (!ctc01Path) return;

        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const chains = parser.parseEdgeComponentChains();

        expect(chains).toHaveLength(1);
        expect(chains[0].headEdgeId).toBe(49);
        expect(chains[0].tailEdgeId).toBe(57);
        expect(chains[0].orderedComponents.map(component => component.headEdgeId)).toEqual([
            49, 1175, 1504, 1524, 1385, 1410, 1724, 1395, 1636, 1750, 1150, 1100,
        ]);
        expect(chains[0].orderedComponents.map(component => component.tailEdgeId)).toEqual([
            1174, 1499, 1328, 1538, 1409, 1731, 1394, 1656, 3514, 1158, 1105, 57,
        ]);
    });

    it('decodes dominant compact type-30/type-31 geometry records across NIST samples', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const geometry = parser.parseCompactGeometryRecords();

            expect(geometry.length).toBeGreaterThan(0);
            expect(new Set(geometry.map(record => record.id)).size).toBe(geometry.length);
            expect(geometry.every(record => record.markerByte === 0x2b || record.markerByte === 0x2d)).toBe(true);
        }
    });

    it('resolves the first CTC_01 edge geometry links through the compact geometry index', () => {
        if (!ctc01Path) return;

        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const edges = parser.parseEdgeRecords();
        const geometry = new Map(parser.parseCompactGeometryRecords().map(record => [record.id, record]));

        expect(edges.slice(0, 8).map(edge => edge.geometryLikeId)).toEqual([757, 765, 770, 773, 774, 775, 777, 780]);
        expect([757, 765, 770, 773, 775, 777, 780].every(id => geometry.has(id))).toBe(true);
        expect(geometry.has(774)).toBe(false);
        expect(geometry.get(757)).toMatchObject({ type: 30, refIds: [746, 848, 849, 1], markerByte: 0x2b });
        expect(geometry.get(770)).toMatchObject({ type: 30, refIds: [750, 1, 765, 1], markerByte: 0x2b });
    });

    it('resolves all FTC_11 edge geometry links to compact type-31 records', () => {
        if (!ftc11Path) return;

        const buf = readFileSync(ftc11Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const edges = parser.parseEdgeRecords();
        const geometry = new Map(parser.parseCompactGeometryRecords().map(record => [record.id, record]));

        expect(edges.map(edge => edge.geometryLikeId)).toEqual([46, 58, 59, 60, 63]);
        expect(edges.every(edge => geometry.get(edge.geometryLikeId)?.type === 31)).toBe(true);
    });

    it('extends the compact geometry index with type-32 and type-38 records', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const base = parser.parseCompactGeometryRecords();
            const extended = parser.parseCompactGeometryLikeRecords();

            expect(extended.length).toBeGreaterThanOrEqual(base.length);
            expect(new Set(extended.map(record => record.id)).size).toBe(extended.length);
            expect(extended.every(record => [30, 31, 32, 38, 134].includes(record.type))).toBe(true);
        }
    });

    it('improves CTC_05 edge geometry resolution through the extended compact index', () => {
        if (!hasSamples) return;
        const targetPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ctc_05_asme1_rd_sw1802.sldprt',
        );
        if (!targetPath) return;

        const buf = readFileSync(targetPath);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const edges = parser.parseEdgeRecords();
        const base = new Set(parser.parseCompactGeometryRecords().map(record => record.id));
        const extended = new Map(parser.parseCompactGeometryLikeRecords().map(record => [record.id, record]));

        const baseResolved = edges.filter(edge => base.has(edge.geometryLikeId)).length;
        const extendedResolved = edges.filter(edge => extended.has(edge.geometryLikeId)).length;

        expect(baseResolved).toBe(295);
        expect(extendedResolved).toBe(326);
        expect(extended.get(1358)).toMatchObject({ type: 38, refIds: [1359, 1360, 1350, 1], markerByte: 0x2b });
        expect(extended.get(1396)).toMatchObject({ type: 38, refIds: [1495, 1487, 1496, 1], markerByte: 0x2b });
    });

    it('captures the type-32 geometry-like branch in CTC_01', () => {
        if (!ctc01Path) return;

        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const extended = new Map(parser.parseCompactGeometryLikeRecords().map(record => [record.id, record]));

        expect(extended.get(1569)).toMatchObject({ type: 32, refIds: [1565, 1978, 3500, 1], markerByte: 0x2b });
        expect(extended.get(3434)).toMatchObject({ type: 32, refIds: [3436, 3430, 3437, 1], markerByte: 0x2b });
    });

    it('captures the FTC_07 compact type-134 geometry-like chain', () => {
        if (!hasSamples) return;
        const targetPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ftc_07_asme1_rd_sw1802.sldprt',
        );
        if (!targetPath) return;

        const buf = readFileSync(targetPath);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const extended = new Map(parser.parseCompactGeometryLikeRecords().map(record => [record.id, record]));

        expect(extended.get(1780)).toMatchObject({ type: 134, refIds: [1618, 1766, 1788, 1], markerByte: 0x2b });
        expect(extended.get(1788)).toMatchObject({ type: 134, refIds: [1795, 1780, 1796, 1], markerByte: 0x2d });
        expect(extended.get(1836)).toMatchObject({ type: 134, refIds: [1843, 1828, 1844, 1], markerByte: 0x2d });
    });

    it('decodes the FTC_07 broad type-133 profile-segment loop', () => {
        if (!ftc07Path) return;

        const buf = readFileSync(ftc07Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const segments = parser.parseBroadProfileSegmentRecords();
        const byId = new Map(segments.map(record => [record.id, record]));

        expect(segments).toHaveLength(15);
        expect(segments.every(record => record.type === 133)).toBe(true);

        const segment46 = byId.get(46);
        expect(segment46).toBeDefined();
        expect(segment46?.refIds).toEqual([2, 48, 16, 1]);
        expect(segment46?.markerByte).toBe(0x2b);
        expect(segment46?.markerOffset).toBe(18);
        expect(segment46?.shift).toBe(3);
        expect(segment46?.startPoint.x).toBeCloseTo(-151.121, 3);
        expect(segment46?.startPoint.y).toBeCloseTo(133.35, 3);
        expect(segment46?.startPoint.z).toBeCloseTo(-76.5738, 3);
        expect(segment46?.endPoint.x).toBeCloseTo(-151.121, 3);
        expect(segment46?.endPoint.y).toBeCloseTo(133.35, 3);
        expect(segment46?.endPoint.z).toBeCloseTo(76.5738, 3);
        expect(segment46?.encodedLength).toBeCloseTo(153.148, 3);
        expect(segment46?.actualLength).toBeCloseTo(153.148, 3);

        const segment88 = byId.get(88);
        expect(segment88).toBeDefined();
        expect(segment88?.refIds).toEqual([2, 90, 87, 1]);
        expect(segment88?.startPoint.x).toBeCloseTo(146.313, 3);
        expect(segment88?.startPoint.y).toBeCloseTo(133.35, 3);
        expect(segment88?.startPoint.z).toBeCloseTo(74.5822, 3);
        expect(segment88?.endPoint.x).toBeCloseTo(146.313, 3);
        expect(segment88?.endPoint.y).toBeCloseTo(133.35, 3);
        expect(segment88?.endPoint.z).toBeCloseTo(-74.5822, 3);
        expect(segment88?.encodedLength).toBeCloseTo(149.164, 3);
        expect(segment88?.actualLength).toBeCloseTo(149.164, 3);
    });

    it('decodes the FTC_07 wrapper chain and wrapper-90 frame placement', () => {
        if (!ftc07Path) return;

        const buf = readFileSync(ftc07Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const wrappers = parser.parseProfileWrapperRecords();
        const byId = new Map(wrappers.map(record => [record.id, record]));

        expect(wrappers.map(record => record.id)).toEqual([16, 48, 51, 54, 57, 60, 63, 66, 69, 72, 75, 78, 81, 84, 87, 90]);

        const wrapper51 = byId.get(51);
        expect(wrapper51).toBeDefined();
        expect(wrapper51?.refIds).toEqual([2, 52, 49, 53]);
        expect(wrapper51?.previousSegmentId).toBe(49);
        expect(wrapper51?.nextSegmentId).toBe(52);
        expect(wrapper51?.primaryMarkerByte).toBe(0x2b);
        expect(wrapper51?.primaryMarkerOffset).toBe(18);
        expect(wrapper51?.primaryShift).toBe(1);
        expect(wrapper51?.primaryPoint?.x).toBeCloseTo(-121.024, 3);
        expect(wrapper51?.primaryPoint?.y).toBeCloseTo(133.35, 3);
        expect(wrapper51?.primaryPoint?.z).toBeCloseTo(-106.671, 3);
        expect(wrapper51?.primaryDirection?.x).toBeCloseTo(-0.707107, 5);
        expect(wrapper51?.primaryDirection?.y).toBeCloseTo(0, 5);
        expect(wrapper51?.primaryDirection?.z).toBeCloseTo(0.707107, 5);
        expect(wrapper51?.framePlacement).toBeNull();

        const wrapper90 = byId.get(90);
        expect(wrapper90).toBeDefined();
        expect(wrapper90?.refIds).toEqual([2, 1, 88, 91]);
        expect(wrapper90?.previousSegmentId).toBe(88);
        expect(wrapper90?.nextSegmentId).toBeNull();
        expect(wrapper90?.primaryPoint?.x).toBeCloseTo(146.313, 3);
        expect(wrapper90?.primaryPoint?.y).toBeCloseTo(133.35, 3);
        expect(wrapper90?.primaryPoint?.z).toBeCloseTo(74.5822, 3);
        expect(wrapper90?.primaryDirection?.x).toBeCloseTo(0, 5);
        expect(wrapper90?.primaryDirection?.y).toBeCloseTo(0, 5);
        expect(wrapper90?.primaryDirection?.z).toBeCloseTo(-1, 5);
        expect(wrapper90?.framePlacement).not.toBeNull();
        expect(wrapper90?.framePlacement?.markerByte).toBe(0x2b);
        expect(wrapper90?.framePlacement?.markerOffset).toBe(243);
        expect(wrapper90?.framePlacement?.shift).toBe(1);
        expect(wrapper90?.framePlacement?.origin.x).toBeCloseTo(0, 6);
        expect(wrapper90?.framePlacement?.origin.y).toBeCloseTo(-115.57, 3);
        expect(wrapper90?.framePlacement?.origin.z).toBeCloseTo(0, 6);
        expect(wrapper90?.framePlacement?.axis.x).toBeCloseTo(0, 6);
        expect(wrapper90?.framePlacement?.axis.y).toBeCloseTo(1, 6);
        expect(wrapper90?.framePlacement?.axis.z).toBeCloseTo(0, 6);
        expect(wrapper90?.framePlacement?.refdir.x).toBeCloseTo(0, 6);
        expect(wrapper90?.framePlacement?.refdir.y).toBeCloseTo(0, 6);
        expect(wrapper90?.framePlacement?.refdir.z).toBeCloseTo(1, 6);

        const wrapper16 = byId.get(16);
        expect(wrapper16).toBeDefined();
        expect(wrapper16?.previousSegmentId).toBeNull();
        expect(wrapper16?.nextSegmentId).toBe(46);
    });

    it('groups the FTC_07 profile skeleton components and recovers the wrapper16 closure', () => {
        if (!ftc07Path) return;

        const buf = readFileSync(ftc07Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const components = parser.parseProfileSkeletonComponents();

        expect(components).toHaveLength(2);

        const closed = components.find(component => component.segmentIds.join(',') === '88,85,82,79,76,73,70,67');
        expect(closed).toBeDefined();
        expect(closed?.closed).toBe(true);
        expect(closed?.closureWrapperId).toBeNull();
        expect(closed?.vertexPoints).toHaveLength(8);
        expect(closed?.vertexPoints[0]?.x).toBeCloseTo(146.313, 3);
        expect(closed?.vertexPoints[0]?.y).toBeCloseTo(133.35, 3);
        expect(closed?.vertexPoints[0]?.z).toBeCloseTo(74.5822, 3);

        const open = components.find(component => component.segmentIds.join(',') === '64,61,58,55,52,49,46');
        expect(open).toBeDefined();
        expect(open?.closed).toBe(false);
        expect(open?.closureWrapperId).toBe(16);
        expect(open?.closurePoint?.x).toBeCloseTo(-151.121, 3);
        expect(open?.closurePoint?.y).toBeCloseTo(133.35, 3);
        expect(open?.closurePoint?.z).toBeCloseTo(76.5738, 3);
        expect(open?.closureDirection?.x).toBeCloseTo(0.707107, 5);
        expect(open?.closureDirection?.y).toBeCloseTo(0, 5);
        expect(open?.closureDirection?.z).toBeCloseTo(0.707107, 5);
        expect(open?.closureLength).toBeCloseTo(42.5637, 3);
        expect(open?.vertexPoints).toHaveLength(8);
        expect(open?.vertexPoints[0]?.x).toBeCloseTo(-151.121, 3);
        expect(open?.vertexPoints[0]?.y).toBeCloseTo(133.35, 3);
        expect(open?.vertexPoints[0]?.z).toBeCloseTo(76.5738, 3);
        expect(open?.vertexPoints[1]?.x).toBeCloseTo(-121.024, 3);
        expect(open?.vertexPoints[1]?.z).toBeCloseTo(106.671, 3);
        expect(open?.vertexPoints[7]?.x).toBeCloseTo(-151.121, 3);
        expect(open?.vertexPoints[7]?.z).toBeCloseTo(-76.5738, 3);
    });

    it('creates conservative alias records for the no-header geometry-like residue', () => {
        if (!hasSamples) return;

        const expectations = new Map([
            ['nist_ctc_01_asme1_rd_sw1802.sldprt', { id: 1195, canonicalId: 1197, type: 38, refIds: [1205, 1195, 1206, 1], markerByte: 0x2d }],
            ['nist_ctc_02_asme1_rc_sw1802.sldprt', { id: 2960, canonicalId: 2962, type: 38, refIds: [2904, 2960, 2969, 1], markerByte: 0x2b }],
            ['nist_ctc_05_asme1_rd_sw1802.sldprt', { id: 1252, canonicalId: 1254, type: 31, refIds: [1261, 1252, 1262, 1], markerByte: 0x2b }],
            ['nist_ftc_07_asme1_rd_sw1802.sldprt', { id: 1857, canonicalId: 1859, type: 30, refIds: [1866, 1857, 1867, 1], markerByte: 0x2d }],
            ['nist_ftc_10_asme1_rb_sw1802.sldprt', { id: 714, canonicalId: 717, type: 31, refIds: [724, 714, 725, 1], markerByte: 0x2b }],
        ]);

        for (const filePath of sampleFiles) {
            const key = basename(filePath).toLowerCase();
            const expected = expectations.get(key);
            if (!expected) continue;

            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const aliases = new Map(parser.parseGeometryLikeAliasRecords().map(record => [record.id, record]));

            expect(aliases.get(expected.id)).toMatchObject(expected);
        }
    });

    it('decodes packed geometry-like records for unresolved edge targets', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const packed = parser.parsePackedGeometryLikeRecords();

            expect(new Set(packed.map(record => record.id)).size).toBe(packed.length);
            expect(packed.every(record => [30, 31, 32].includes(record.type))).toBe(true);
            expect(packed.every(record => record.markerByte === 0x2b || record.markerByte === 0x2d)).toBe(true);
        }
    });

    it('combines direct and alias geometry-like indices for full edge resolution', () => {
        if (!hasSamples) return;

        for (const filePath of sampleFiles) {
            const buf = readFileSync(filePath);
            const extraction = SldprtContainerParser.extractParasolid(buf);
            expect(extraction).not.toBeNull();
            if (!extraction) continue;

            const parser = new ParasolidParser(extraction.data);
            const compact = new Set(parser.parseCompactGeometryLikeRecords().map(record => record.id));
            const combined = new Set(parser.parseAllGeometryLikeRecords().map(record => record.id));
            const edges = parser.parseEdgeRecords();

            const compactResolved = edges.filter(edge => compact.has(edge.geometryLikeId)).length;
            const combinedResolved = edges.filter(edge => combined.has(edge.geometryLikeId)).length;

            expect(combinedResolved).toBeGreaterThanOrEqual(compactResolved);
            expect(combinedResolved).toBe(edges.length);
        }
    });

    it('captures representative CTC_01 packed geometry-like records', () => {
        if (!ctc01Path) return;

        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const packed = new Map(parser.parsePackedGeometryLikeRecords().map(record => [record.id, record]));
        const combined = new Set(parser.parseAllGeometryLikeRecords().map(record => record.id));
        const edges = parser.parseEdgeRecords();

        expect(packed.get(774)).toMatchObject({ type: 31, refIds: [764, 765, 775, 1], markerByte: 0x2b, trailer: 1 });
        expect(packed.get(3430)).toMatchObject({ type: 32, refIds: [3433, 3427, 3434, 1], markerByte: 0x2d, trailer: 1 });
        expect(packed.get(10)).toMatchObject({ type: 30, refIds: [44, 45, 1, 1], markerByte: 0x2d, trailer: 1 });
        expect(edges.filter(edge => combined.has(edge.geometryLikeId)).length).toBe(358);
    });

    it('raises CTC_05 geometry-like resolution to the alias-augmented ceiling', () => {
        if (!hasSamples) return;
        const targetPath = sampleFiles.find(filePath =>
            basename(filePath).toLowerCase() === 'nist_ctc_05_asme1_rd_sw1802.sldprt',
        );
        if (!targetPath) return;

        const buf = readFileSync(targetPath);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const combined = new Set(parser.parseAllGeometryLikeRecords().map(record => record.id));
        const edges = parser.parseEdgeRecords();

        expect(edges.filter(edge => combined.has(edge.geometryLikeId)).length).toBe(330);
    });

    it('recovers the CTC_02 face-linked slot-6 10mm cylinder from a short type-31 wrapper', () => {
        if (!ctc02Path) return;

        const buf = readFileSync(ctc02Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasFaceLinkedCylinder = model.surfaces
            .filter(surface => surface.surfaceType === 'cylinder')
            .some(surface => cylinderMatches(
                surface.params as TestCylinderParams,
                {
                    origin: { x: -183.664, y: 710.336, z: -38.4279 },
                    axis: { x: -0.034861, y: 0.0469782, z: 0.998287 },
                    radius: 10,
                },
                0.2,
                0.05,
            ));

        expect(hasFaceLinkedCylinder).toBe(true);
    });

    it('recovers the CTC_05 face-linked slot-6 6.35mm cylinder from a short type-31 wrapper', () => {
        if (!ctc05Path) return;

        const buf = readFileSync(ctc05Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasFaceLinkedCylinder = model.surfaces
            .filter(surface => surface.surfaceType === 'cylinder')
            .some(surface => cylinderMatches(
                surface.params as TestCylinderParams,
                {
                    origin: { x: 139.266, y: -76.2, z: 31.75 },
                    axis: { x: 0, y: 0, z: 1 },
                    radius: 6.35,
                },
                0.2,
                0.05,
            ));

        expect(hasFaceLinkedCylinder).toBe(true);
    });

    it('finds entity classes in a real transmit file', () => {
        if (!hasSamples) return;
        const buf = readFileSync(sampleFiles[0]);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const classes = parser.findEntityClasses();
        expect(classes.length).toBeGreaterThan(0);
        expect(classes).toContain('BODY');
    });

    it('counts marker-bearing entity records in CTC_01', () => {
        if (!ctc01Path) return;
        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const counts = parser.countEntityRecords();
        expect(counts.pRecords + counts.qRecords).toBeGreaterThan(0);
    });

    it('extracts markerless CTC_03 without named schema classes', () => {
        if (!ctc03Path) return;
        const extraction = SldprtContainerParser.extractParasolid(readFileSync(ctc03Path));
        expect(extraction).not.toBeNull();
        const parser = new ParasolidParser(extraction!.data);
        expect(parser.countEntityRecords()).toEqual({ pRecords: 0, qRecords: 0 });
        expect(parser.parseSchemaMetadata()?.namedClasses).toEqual([]);
        expect(parser.extractCoordinates().length).toBeGreaterThan(0);
    });

    it('extracts coordinates from a real transmit file', () => {
        if (!hasSamples) return;
        const buf = readFileSync(sampleFiles[0]);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const coords = parser.extractCoordinates();
        expect(coords.length).toBeGreaterThan(0);
        // Each coordinate should have finite x, y, z
        for (const pt of coords) {
            expect(isFinite(pt.x)).toBe(true);
            expect(isFinite(pt.y)).toBe(true);
            expect(isFinite(pt.z)).toBe(true);
        }
    });

    it('parse() returns a PsModel with vertices', () => {
        if (!hasSamples) return;
        const buf = readFileSync(sampleFiles[0]);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();
        expect(model.vertices.length).toBeGreaterThan(0);
        expect(model.bodies.length).toBeGreaterThanOrEqual(0);
    });

    it('recovers FTC_11 as a reusable axisymmetric ring model', () => {
        if (!ftc11Path) return;

        const buf = readFileSync(ftc11Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        expect(model.surfaces.filter(s => s.surfaceType === 'plane')).toHaveLength(2);
        expect(model.surfaces.filter(s => s.surfaceType === 'cylinder')).toHaveLength(2);
        expect(model.surfaces.filter(s => s.surfaceType === 'torus')).toHaveLength(2);
        expect(model.faces).toHaveLength(6);
        expect(model.loops).toHaveLength(12);
        expect(model.edges).toHaveLength(6);
        expect(model.curves.filter(c => c.curveType === 'circle')).toHaveLength(6);
    });

    it('infers FTC_07 outer-blend torus families from bounded plane holes', () => {
        if (!ftc07Path) return;

        const buf = readFileSync(ftc07Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();
        const torusSurfaces = model.surfaces.filter(surface => surface.surfaceType === 'torus');
        const torusFaces = model.faces.filter(face => torusSurfaces.some(surface => surface.id === face.surface));

        expect(torusSurfaces.length).toBeGreaterThanOrEqual(4);
        expect(torusFaces.length).toBeGreaterThanOrEqual(4);

        const expectedTori: TestTorusParams[] = [
            {
                origin: { x: -107.95, y: -105.664, z: -82.55 },
                axis: { x: 0, y: 1, z: 0 },
                majorRadius: 11.202,
                minorRadius: 1.524,
            },
            {
                origin: { x: 107.95, y: -105.664, z: -82.55 },
                axis: { x: 0, y: 1, z: 0 },
                majorRadius: 11.202,
                minorRadius: 1.524,
            },
            {
                origin: { x: -107.95, y: -105.664, z: 82.55 },
                axis: { x: 0, y: 1, z: 0 },
                majorRadius: 11.202,
                minorRadius: 1.524,
            },
            {
                origin: { x: 107.95, y: -105.664, z: 82.55 },
                axis: { x: 0, y: 1, z: 0 },
                majorRadius: 11.202,
                minorRadius: 1.524,
            },
        ];

        for (const expectedTorus of expectedTori) {
            expect(
                torusSurfaces.some((surface) => torusMatches(surface.params as TestTorusParams, expectedTorus, 0.1, 0.1)),
            ).toBe(true);
        }
    });

    it('infers the FTC_08 small outer-blend torus family from bounded plane holes', () => {
        if (!ftc08Path) return;

        const buf = readFileSync(ftc08Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();
        const torusSurfaces = model.surfaces.filter(surface => surface.surfaceType === 'torus');
        const torusFaces = model.faces.filter(face => torusSurfaces.some(surface => surface.id === face.surface));

        expect(torusSurfaces.length).toBeGreaterThanOrEqual(2);
        expect(torusFaces.length).toBeGreaterThanOrEqual(2);

        const expectedTori: TestTorusParams[] = [
            {
                origin: { x: -121.285, y: 76.2, z: 47.752 },
                axis: { x: 0, y: 0, z: 1 },
                majorRadius: 2.413,
                minorRadius: 0.762,
            },
            {
                origin: { x: -127.635, y: 76.2, z: 47.752 },
                axis: { x: 0, y: 0, z: 1 },
                majorRadius: 2.413,
                minorRadius: 0.762,
            },
        ];

        for (const expectedTorus of expectedTori) {
            expect(
                torusSurfaces.some((surface) => torusMatches(surface.params as TestTorusParams, expectedTorus, 0.1, 0.1)),
            ).toBe(true);
        }
    });

    it('infers CTC_04 apex cones from coaxial cylinder transitions', () => {
        if (!ctc04Path) return;

        const buf = readFileSync(ctc04Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        // Regression target from clean-room analysis: 12 reference apex cones
        // can be recovered from repeated 5mm -> 10mm coaxial cylinder steps.
        expect(model.surfaces.filter(s => s.surfaceType === 'cone').length).toBeGreaterThanOrEqual(12);
    });

    it('recovers representative CTC_04 countersink-hole chamfers from zero-support cylinder stacks', () => {
        if (!ctc04Path) return;

        const buf = readFileSync(ctc04Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasCountersinkChamfer = model.surfaces
            .filter(surface => surface.surfaceType === 'cone')
            .some(surface => coneMatchesCanonical(
                surface.params as TestConeParams,
                {
                    origin: { x: 35, y: 760, z: 27 },
                    axis: { x: 0, y: 0, z: 1 },
                    radius: 7,
                    halfAngle: Math.PI / 4,
                },
            ));

        expect(hasCountersinkChamfer).toBe(true);
    });

    it('recovers representative CTC_04 59-degree apex cones from direct raw sections', () => {
        if (!ctc04Path) return;

        const buf = readFileSync(ctc04Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasApexCone = model.surfaces
            .filter(surface => surface.surfaceType === 'cone')
            .some(surface => coneMatchesCanonical(
                surface.params as TestConeParams,
                {
                    origin: { x: 26.25, y: 625, z: -63.0030397327 },
                    axis: { x: 0, y: 0, z: -1 },
                    radius: 0,
                    halfAngle: 1.02974425868,
                },
            ));

        expect(hasApexCone).toBe(true);
    });

    it('does not turn representative CTC_04 through-hole chamfers into 59-degree tip cones', () => {
        if (!ctc04Path) return;

        const buf = readFileSync(ctc04Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasArtificialTipCone = model.surfaces
            .filter(surface => surface.surfaceType === 'cone')
            .some(surface => coneMatchesCanonical(
                surface.params as TestConeParams,
                {
                    origin: { x: 35, y: 20, z: -4.2061900511779 },
                    axis: { x: 0, y: 0, z: 1 },
                    radius: 0,
                    halfAngle: 59,
                },
            ));

        expect(hasArtificialTipCone).toBe(false);
    });

    it('does not infer mirrored X-axis through-hole tip cones in CTC_04', () => {
        if (!ctc04Path) return;

        const buf = readFileSync(ctc04Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasMirroredThroughHoleTipCone = model.surfaces
            .filter(surface => surface.surfaceType === 'cone')
            .some(surface => coneMatchesCanonical(
                surface.params as TestConeParams,
                {
                    origin: { x: -9.4956969048622, y: 402.5, z: -78 },
                    axis: { x: -1, y: 0, z: 0 },
                    radius: 0,
                    halfAngle: 59,
                },
            ));

        expect(hasMirroredThroughHoleTipCone).toBe(false);
    });

    it('preserves the mirrored +X CTC_05 59-degree drill-tip cones after cone deduplication', () => {
        if (!ctc05Path) return;

        const buf = readFileSync(ctc05Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasPositiveXDrillTip = model.surfaces
            .filter(surface => surface.surfaceType === 'cone')
            .some(surface => coneMatchesCanonical(
                surface.params as TestConeParams,
                {
                    origin: { x: 55.20724295081085, y: -33.22560039632338, z: 241.3 },
                    axis: { x: 1, y: 0, z: 0 },
                    radius: 0,
                    halfAngle: 59,
                },
            ));

        expect(hasPositiveXDrillTip).toBe(true);
    });

    it('recovers representative CTC_05 large 45-degree Z-axis frusta from zero-support cylinder steps', () => {
        if (!ctc05Path) return;

        const buf = readFileSync(ctc05Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasLargeZFrustum = model.surfaces
            .filter(surface => surface.surfaceType === 'cone')
            .some(surface => coneMatchesCanonical(
                surface.params as TestConeParams,
                {
                    origin: { x: 0, y: 0, z: 127 },
                    axis: { x: 0, y: 0, z: -1 },
                    radius: 146.05,
                    halfAngle: Math.PI / 4,
                },
            ));

        expect(hasLargeZFrustum).toBe(true);
    });

    it('does not keep the CTC_05 sub-degree raw cone artifacts as conical surfaces', () => {
        if (!ctc05Path) return;

        const buf = readFileSync(ctc05Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasSubDegreeArtifact = model.surfaces
            .filter(surface => surface.surfaceType === 'cone')
            .some(surface => coneMatchesCanonical(
                surface.params as TestConeParams,
                {
                    origin: { x: 95.25, y: -83.17423889221735, z: 133.35 },
                    axis: { x: 0, y: -0.9762960071199333, z: 0.21643961393810335 },
                    radius: 6.504174915897134,
                    halfAngle: 0.00635,
                },
                0.1,
                0.001,
            ));

        expect(hasSubDegreeArtifact).toBe(false);
    });

    it('does not infer the CTC_05 stepped ring counterbores as 59-degree tip cones', () => {
        if (!ctc05Path) return;

        const buf = readFileSync(ctc05Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasFalseRingTipCone = model.surfaces
            .filter(surface => surface.surfaceType === 'cone')
            .some(surface => coneMatchesCanonical(
                surface.params as TestConeParams,
                {
                    origin: { x: -192.47414599109146, y: -111.125, z: -5.723197396237518 },
                    axis: { x: 0, y: 0, z: 1 },
                    radius: 0,
                    halfAngle: 59,
                },
            ));

        expect(hasFalseRingTipCone).toBe(false);
    });

    it('recovers the mirrored CTC_05 Z-axis 59-degree drill-tip cones despite supported counterbore sections', () => {
        if (!ctc05Path) return;

        const buf = readFileSync(ctc05Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasMirroredZDrillTips = [
            {
                origin: { x: -203.2, y: 0, z: 14.3 },
                axis: { x: 0, y: 0, z: 1 },
                radius: 2.46,
                halfAngle: 59,
            },
            {
                origin: { x: 203.2, y: 0, z: 14.3 },
                axis: { x: 0, y: 0, z: 1 },
                radius: 2.46,
                halfAngle: 59,
            },
        ].every((expected) => model.surfaces
            .filter(surface => surface.surfaceType === 'cone')
            .some(surface => coneMatchesCanonical(surface.params as TestConeParams, expected, 0.15, 0.02)));

        expect(hasMirroredZDrillTips).toBe(true);
    });

    it('recovers the CTC_01 59-degree drill-tip cones from raw cylinder sections', () => {
        if (!ctc01Path) return;

        const buf = readFileSync(ctc01Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasDrillTip = model.surfaces
            .filter(s => s.surfaceType === 'cone')
            .some(surface => {
                return coneMatchesCanonical(surface.params as TestConeParams, {
                    origin: { x: 30, y: -80, z: -25 },
                    axis: { x: 0, y: -1, z: 0 },
                    radius: 10,
                    halfAngle: 59,
                });
            });

        expect(hasDrillTip).toBe(true);
    });

    it('recovers the FTC_06 zero-support taper cones from raw cylinder sections', () => {
        if (!ftc06Path) return;

        const buf = readFileSync(ftc06Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();
        const targetAngle = 9.462322208025617;

        const hasTaper = model.surfaces
            .filter(s => s.surfaceType === 'cone')
            .some(surface => {
                const params = surface.params as {
                    origin: { x: number; y: number; z: number };
                    axis: { x: number; y: number; z: number };
                    radius: number;
                    halfAngle: number;
                };
                return Math.abs(params.origin.x - 76.2) < 0.1 &&
                    Math.abs(params.origin.y - 85.09) < 0.1 &&
                    Math.abs(params.origin.z + 158.75) < 0.1 &&
                    Math.abs(params.axis.y + 1) < 0.01 &&
                    Math.abs(params.radius - 9.525) < 0.1 &&
                    Math.abs(params.halfAngle - targetAngle) < 0.02;
            });

        expect(hasTaper).toBe(true);
    });

    it('recovers the FTC_06 59-degree drill-tip cones from raw cylinder sections', () => {
        if (!ftc06Path) return;

        const buf = readFileSync(ftc06Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();
        const cones = model.surfaces.filter(s => s.surfaceType === 'cone');

        const hasDrillTip = cones
            .some(surface => {
                return coneMatchesCanonical(surface.params as TestConeParams, {
                    origin: { x: 76.2, y: 72.39, z: -158.75 },
                    axis: { x: 0, y: 1, z: 0 },
                    radius: 3.175,
                    halfAngle: 59,
                });
            });

        expect(hasDrillTip).toBe(true);
        expect(cones).toHaveLength(4);
    });

    it('recovers representative FTC_07 shallow 2-degree compact cone pairs', () => {
        if (!ftc07Path) return;

        const buf = readFileSync(ftc07Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();
        const shallowAngle = 2 * Math.PI / 180;

        const hasRepresentativeCones = [
            {
                expected: {
                    origin: { x: 139.192, y: 11.379, z: -71.633 },
                    axis: { x: 0, y: 1, z: 0 },
                    radius: 11.882523,
                    halfAngle: shallowAngle,
                },
                positionTol: 1.0,
            },
            {
                expected: {
                    origin: { x: -139.192, y: 11.379, z: 71.633 },
                    axis: { x: 0, y: 1, z: 0 },
                    radius: 11.882523,
                    halfAngle: shallowAngle,
                },
                positionTol: 1.0,
            },
            {
                expected: {
                    origin: { x: 139.192, y: 11.379, z: -71.633 },
                    axis: { x: 0, y: -1, z: 0 },
                    radius: 7.167477,
                    halfAngle: shallowAngle,
                },
                positionTol: 5.0,
            },
            {
                expected: {
                    origin: { x: -139.192, y: 11.379, z: 71.633 },
                    axis: { x: 0, y: -1, z: 0 },
                    radius: 7.167477,
                    halfAngle: shallowAngle,
                },
                positionTol: 5.0,
            },
        ].every(({ expected, positionTol }) => model.surfaces
            .filter(surface => surface.surfaceType === 'cone')
            .some(surface => coneMatchesCanonical(surface.params as TestConeParams, expected, positionTol, 0.02)));

        expect(hasRepresentativeCones).toBe(true);
    });

    it('places the FTC_07 shallow 2-degree cone centers between the recovered profile skeleton loops', () => {
        if (!ftc07Path) return;

        const distancePointToSegment2D = (
            point: { x: number; z: number },
            start: { x: number; z: number },
            end: { x: number; z: number },
        ): number => {
            const dx = end.x - start.x;
            const dz = end.z - start.z;
            const lengthSq = dx * dx + dz * dz;
            if (lengthSq <= 1e-12) return Math.hypot(point.x - start.x, point.z - start.z);
            const t = ((point.x - start.x) * dx + (point.z - start.z) * dz) / lengthSq;
            const clamped = Math.max(0, Math.min(1, t));
            const projX = start.x + clamped * dx;
            const projZ = start.z + clamped * dz;
            return Math.hypot(point.x - projX, point.z - projZ);
        };

        const minDistanceToLoop2D = (
            point: { x: number; z: number },
            vertices: Array<{ x: number; z: number }>,
        ): number => {
            let best = Infinity;
            for (let index = 0; index < vertices.length; index++) {
                const start = vertices[index];
                const end = vertices[(index + 1) % vertices.length];
                best = Math.min(best, distancePointToSegment2D(point, start, end));
            }
            return best;
        };

        const normalize = (vector: { x: number; y: number; z: number }) => {
            const length = Math.hypot(vector.x, vector.y, vector.z) || 1;
            return {
                x: vector.x / length,
                y: vector.y / length,
                z: vector.z / length,
            };
        };

        const buf = readFileSync(ftc07Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const components = parser.parseProfileSkeletonComponents()
            .map((component) => ({
                ...component,
                avgRadius: component.vertexPoints.reduce((sum, point) => sum + Math.hypot(point.x, point.z), 0) / component.vertexPoints.length,
            }))
            .sort((left, right) => right.avgRadius - left.avgRadius);
        const model = parser.parse();
        const targetHalfAngle = 2 * Math.PI / 180;

        const centerMap = new Map<string, { origin: { x: number; y: number; z: number }; radii: number[] }>();
        for (const surface of model.surfaces) {
            if (surface.surfaceType !== 'cone') continue;

            const params = surface.params as TestConeParams;
            const axis = normalize(params.axis);
            if (Math.abs(Math.abs(axis.y) - 1) >= 1e-3 || Math.abs(axis.x) >= 1e-3 || Math.abs(axis.z) >= 1e-3) continue;
            if (Math.abs(Math.abs(params.halfAngle) - targetHalfAngle) >= 0.02) continue;
            if (params.origin.y <= 0 || params.origin.y >= 30) continue;
            if (params.radius <= 5 || params.radius >= 15) continue;

            const key = `${params.origin.x.toFixed(3)}|${params.origin.z.toFixed(3)}`;
            const bucket = centerMap.get(key) ?? { origin: params.origin, radii: [] };
            bucket.radii.push(params.radius);
            centerMap.set(key, bucket);
        }

        expect(components).toHaveLength(2);
        expect(centerMap.size).toBe(8);

        for (const center of centerMap.values()) {
            const sortedRadii = [...center.radii].sort((left, right) => right - left);
            expect(sortedRadii).toHaveLength(2);

            const loopDistances = components.map((component) => minDistanceToLoop2D(center.origin, component.vertexPoints));
            expect(Math.abs(loopDistances[0] - sortedRadii[0])).toBeLessThan(0.15);
            expect(Math.abs(loopDistances[1] - sortedRadii[1])).toBeLessThan(0.15);
        }
    });

    it('recovers the FTC_07 short-gap 59-degree drill-tip cone family from repeated quarter-inch raw sections', () => {
        if (!ftc07Path) return;

        const buf = readFileSync(ftc07Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const model = new ParasolidParser(extraction.data).parse();
        const targetHalfAngle = 59 * Math.PI / 180;
        const shortGapTips = model.surfaces
            .filter((surface): surface is { surfaceType: 'cone'; params: TestConeParams } => surface.surfaceType === 'cone')
            .filter((surface) => {
                const canonical = canonicalizeTestCone(surface.params);
                return Math.abs(canonical.halfAngle - targetHalfAngle) < 0.02 &&
                    Math.abs(canonical.axis.x) < 0.01 &&
                    Math.abs(canonical.axis.z) < 0.01 &&
                    canonical.axis.y > 0.99 &&
                    Math.abs(surface.params.radius - 1.5875) < 0.05;
            });

        expect(shortGapTips).toHaveLength(8);
        expect(shortGapTips.some((surface) => coneMatchesCanonical(surface.params, {
            origin: { x: 107.95, y: -112.714, z: 82.55 },
            axis: { x: 0, y: 1, z: 0 },
            radius: 1.5875,
            halfAngle: 59,
        }, 0.2, 0.02))).toBe(true);
        expect(shortGapTips.some((surface) => coneMatchesCanonical(surface.params, {
            origin: { x: 142.875, y: 4.126, z: 98.425 },
            axis: { x: 0, y: 1, z: 0 },
            radius: 1.5875,
            halfAngle: 59,
        }, 0.2, 0.02))).toBe(true);
    });

    it('recovers the FTC_07 shallow 1-degree upper taper family from negative-Y short-gap stacks', () => {
        if (!ftc07Path) return;

        const buf = readFileSync(ftc07Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const model = new ParasolidParser(extraction.data).parse();
        const targetHalfAngle = Math.PI / 180;
        const shallowEntries = model.surfaces
            .filter((surface): surface is { surfaceType: 'cone'; params: TestConeParams } => surface.surfaceType === 'cone')
            .filter((surface) => {
                const canonical = canonicalizeTestCone(surface.params);
                return Math.abs(canonical.halfAngle - targetHalfAngle) < 0.002 &&
                    Math.abs(canonical.axis.x) < 0.01 &&
                    Math.abs(canonical.axis.z) < 0.01 &&
                    canonical.axis.y < -0.99 &&
                    Math.abs(surface.params.radius - 12.7) < 0.05;
            });

        expect(shallowEntries).toHaveLength(4);
        expect(shallowEntries.some((surface) => coneMatchesCanonical(surface.params, {
            origin: { x: 107.95, y: -104.14, z: 82.55 },
            axis: { x: 0, y: -1, z: 0 },
            radius: 12.7,
            halfAngle: targetHalfAngle,
        }, 0.2, 0.002))).toBe(true);
        expect(shallowEntries.some((surface) => coneMatchesCanonical(surface.params, {
            origin: { x: -107.95, y: -104.14, z: -82.55 },
            axis: { x: 0, y: -1, z: 0 },
            radius: 12.7,
            halfAngle: targetHalfAngle,
        }, 0.2, 0.002))).toBe(true);
    });

    it('recovers representative sphere surfaces from multi-axis raw cylinder clusters', () => {
        if (!ftc07Path || !ctc02Path) return;

        const ftc07Extraction = SldprtContainerParser.extractParasolid(readFileSync(ftc07Path));
        const ctc02Extraction = SldprtContainerParser.extractParasolid(readFileSync(ctc02Path));
        expect(ftc07Extraction).not.toBeNull();
        expect(ctc02Extraction).not.toBeNull();
        if (!ftc07Extraction || !ctc02Extraction) return;

        const ftc07Model = new ParasolidParser(ftc07Extraction.data).parse();
        const ctc02Model = new ParasolidParser(ctc02Extraction.data).parse();

        const ftc07HasRepresentativeSphere = ftc07Model.surfaces
            .filter(surface => surface.surfaceType === 'sphere')
            .some(surface => sphereMatches(surface.params as TestSphereParams, {
                origin: { x: -147.3, y: -117.6, z: 102.8 },
                radius: 3.048,
            }, 0.2, 0.02));
        const ctc02HasRepresentativeSphere = ctc02Model.surfaces
            .filter(surface => surface.surfaceType === 'sphere')
            .some(surface => sphereMatches(surface.params as TestSphereParams, {
                origin: { x: 214.3, y: 35.7, z: -305.0 },
                radius: 25.0,
            }, 0.2, 0.02));

        expect(ftc07HasRepresentativeSphere).toBe(true);
        expect(ctc02HasRepresentativeSphere).toBe(true);
    });

    it('does not keep denormalized FTC_07 tiny-radius surfaces or circles', () => {
        if (!ftc07Path) return;

        const buf = readFileSync(ftc07Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasTinySurface = model.surfaces
            .filter(surface => surface.surfaceType === 'cylinder' || surface.surfaceType === 'cone')
            .some(surface => {
                const radius = (surface.params as { radius?: number }).radius;
                return typeof radius === 'number' && radius < 0.01;
            });
        const hasTinyCircle = model.curves
            .filter(curve => curve.curveType === 'circle')
            .some(curve => {
                const radius = (curve.params as { radius?: number }).radius;
                return typeof radius === 'number' && radius < 0.01;
            });

        expect(hasTinySurface).toBe(false);
        expect(hasTinyCircle).toBe(false);
    });

    it('recovers the FTC_09 micro-chamfer cones from raw cylinder origins', () => {
        if (!ftc09Path) return;

        const buf = readFileSync(ftc09Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const hasChamfer = model.surfaces
            .filter(s => s.surfaceType === 'cone')
            .some(surface => {
                const params = surface.params as {
                    origin: { x: number; y: number; z: number };
                    axis: { x: number; y: number; z: number };
                    radius: number;
                    halfAngle: number;
                };
                return Math.abs(params.origin.x + 82.55) < 0.1 &&
                    Math.abs(params.origin.y - 2.27584) < 0.1 &&
                    Math.abs(params.origin.z + 107.95) < 0.1 &&
                    Math.abs(params.axis.y - 1) < 0.01 &&
                    Math.abs(params.radius - 2.9718) < 0.1 &&
                        Math.abs(params.halfAngle - 45) < 0.02;
            });

        expect(hasChamfer).toBe(true);
    });

    it('builds FTC_09 cone faces from coaxial cylinder sections when cone vertices are absent', () => {
        if (!ftc09Path) return;

        const buf = readFileSync(ftc09Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const coneSurfaceIds = new Set(
            model.surfaces
                .filter(surface => surface.surfaceType === 'cone')
                .map(surface => surface.id),
        );
        const coneFaces = model.faces.filter(face => coneSurfaceIds.has(face.surface));

        expect(coneSurfaceIds.size).toBe(4);
        expect(coneFaces).toHaveLength(coneSurfaceIds.size);
    });

    it('recovers the FTC_10 half-radius drill-tip cones from low-support raw cylinder sections', () => {
        if (!ftc10Path) return;

        const buf = readFileSync(ftc10Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();
        const cones = model.surfaces.filter(s => s.surfaceType === 'cone');

        const hasXAxisDrillTip = cones.some(surface => {
            const params = surface.params as {
                origin: { x: number; y: number; z: number };
                axis: { x: number; y: number; z: number };
                radius: number;
                halfAngle: number;
            };
            return Math.abs(params.origin.x - 26.67) < 0.1 &&
                Math.abs(params.origin.y - 15) < 0.1 &&
                Math.abs(params.origin.z + 25) < 0.1 &&
                Math.abs(params.axis.x - 1) < 0.01 &&
                Math.abs(params.radius - 1.375) < 0.1 &&
                Math.abs(params.halfAngle - 59) < 0.02;
        });

        const hasYAxisDrillTip = cones.some(surface => {
            const params = surface.params as {
                origin: { x: number; y: number; z: number };
                axis: { x: number; y: number; z: number };
                radius: number;
                halfAngle: number;
            };
            return Math.abs(params.origin.x - 53.9) < 0.1 &&
                Math.abs(params.origin.y - 14.63) < 0.1 &&
                Math.abs(params.origin.z + 30) < 0.1 &&
                Math.abs(params.axis.y - 1) < 0.01 &&
                Math.abs(params.radius - 0.615) < 0.1 &&
                Math.abs(params.halfAngle - 59) < 0.02;
        });

        const hasCompletedYAxisPair = cones.some(surface => {
            const params = surface.params as {
                origin: { x: number; y: number; z: number };
                axis: { x: number; y: number; z: number };
                radius: number;
                halfAngle: number;
            };
            return Math.abs(params.origin.x - 31.9) < 0.1 &&
                Math.abs(params.origin.y - 14.63) < 0.1 &&
                Math.abs(params.origin.z + 30) < 0.1 &&
                Math.abs(params.axis.y - 1) < 0.01 &&
                Math.abs(params.radius - 0.615) < 0.1 &&
                Math.abs(params.halfAngle - 59) < 0.02;
        });

        const hasCompletedUpperPair = cones.some(surface => {
            const params = surface.params as {
                origin: { x: number; y: number; z: number };
                axis: { x: number; y: number; z: number };
                radius: number;
                halfAngle: number;
            };
            return Math.abs(params.origin.x - 35.1) < 0.1 &&
                Math.abs(params.origin.y - 14.63) < 0.1 &&
                Math.abs(params.origin.z + 20) < 0.1 &&
                Math.abs(params.axis.y - 1) < 0.01 &&
                Math.abs(params.radius - 0.615) < 0.1 &&
                Math.abs(params.halfAngle - 59) < 0.02;
        });

        expect(hasXAxisDrillTip).toBe(true);
        expect(hasYAxisDrillTip).toBe(true);
        expect(hasCompletedYAxisPair).toBe(true);
        expect(hasCompletedUpperPair).toBe(true);
        expect(cones).toHaveLength(8);
    });

    it('builds representative CTC_02 59-degree drill-tip cone faces from same-radius sections', () => {
        if (!ctc02Path) return;

        const buf = readFileSync(ctc02Path);
        const extraction = SldprtContainerParser.extractParasolid(buf);
        expect(extraction).not.toBeNull();
        if (!extraction) return;

        const parser = new ParasolidParser(extraction.data);
        const model = parser.parse();

        const representativeSurfaceIds = model.surfaces
            .filter(surface => surface.surfaceType === 'cone')
            .filter(surface => {
                const params = surface.params as TestConeParams;

                return coneMatchesCanonical(params, {
                    origin: { x: 35, y: 20, z: -30 },
                    axis: { x: 0, y: 0, z: 1 },
                    radius: 5.05,
                    halfAngle: 59,
                }) || coneMatchesCanonical(params, {
                    origin: { x: -25, y: 128, z: -335 },
                    axis: { x: 0, y: 0, z: -1 },
                    radius: 4.19,
                    halfAngle: 59,
                }) || coneMatchesCanonical(params, {
                    origin: { x: -240, y: 288, z: -185 },
                    axis: { x: -1, y: 0, z: 0 },
                    radius: 4.19,
                    halfAngle: 59,
                });
            })
            .map(surface => surface.id);

        const coneFaceSurfaceIds = new Set(model.faces.map(face => face.surface));

        expect(representativeSurfaceIds).toHaveLength(3);
        expect(representativeSurfaceIds.every(surfaceId => coneFaceSurfaceIds.has(surfaceId))).toBe(true);
    });
});

// ── End-to-end conversion tests ─────────────────────────────────────────────

describeWithSamples('convertSldprtToStep — NIST samples', () => {
    it.each(sampleFiles.map(f => [basename(f), f]))(
        '%s → produces a non-null conversion result',
        (_name, filePath) => {
            const result = getCachedConversion(filePath as string);
            expect(result).not.toBeNull();
        },
    );

    it.each(sampleFiles.map(f => [basename(f), f]))(
        '%s → STEP output starts with ISO-10303-21',
        (_name, filePath) => {
            const result = getCachedConversion(filePath as string);
            if (!result) return;
            expect(result.step.startsWith('ISO-10303-21;')).toBe(true);
        },
    );

    it.each(sampleFiles.map(f => [basename(f), f]))(
        '%s → STEP output ends with END-ISO-10303-21',
        (_name, filePath) => {
            const result = getCachedConversion(filePath as string);
            if (!result) return;
            expect(result.step).toContain('END-ISO-10303-21;');
        },
    );

    it.each(sampleFiles.map(f => [basename(f), f]))(
        '%s → STEP contains HEADER and DATA sections',
        (_name, filePath) => {
            const result = getCachedConversion(filePath as string);
            if (!result) return;
            expect(result.step).toContain('HEADER;');
            expect(result.step).toContain('DATA;');
            expect(result.step).toContain('ENDSEC;');
        },
    );

    it.each(sampleFiles.map(f => [basename(f), f]))(
        '%s → STEP contains required AP214 context entities',
        (_name, filePath) => {
            const result = getCachedConversion(filePath as string);
            if (!result) return;
            expect(result.step).toContain('APPLICATION_CONTEXT');
            expect(result.step).toContain('PRODUCT_DEFINITION');
            expect(result.step).toContain('AUTOMOTIVE_DESIGN');
        },
    );

    it.each(sampleFiles.map(f => [basename(f), f]))(
        '%s → STEP contains CARTESIAN_POINT entities',
        (_name, filePath) => {
            const result = getCachedConversion(filePath as string);
            if (!result) return;
            expect(result.step).toContain('CARTESIAN_POINT');
        },
    );

    it.each(sampleFiles.map(f => [basename(f), f]))(
        '%s → STEP contains geometric representation',
        (_name, filePath) => {
            const result = getCachedConversion(filePath as string);
            if (!result) return;
            expect(result.step).toContain('GEOMETRIC_REPRESENTATION_CONTEXT');
            expect(result.step).toContain('LENGTH_UNIT');
        },
    );

    it.each(sampleFiles.map(f => [basename(f), f]))(
        '%s → model has vertices and topology',
        (_name, filePath) => {
            const result = getCachedConversion(filePath as string);
            if (!result) return;
            expect(result.model.vertices.length).toBeGreaterThan(0);
            expect(result.parasolidSize).toBeGreaterThan(0);
            expect(result.containerFormat).toBe('sw3d');
        },
    );

    it.each(sampleFiles.map(f => [basename(f), f]))(
        '%s → entities have sequential IDs',
        (_name, filePath) => {
            const result = getCachedConversion(filePath as string);
            if (!result) return;
            for (let i = 0; i < result.entities.length; i++) {
                expect(result.entities[i].id).toBe(i + 1);
            }
        },
    );
});

// ── STEP format validity ────────────────────────────────────────────────────

describeWithSamples('STEP format validity — NIST samples', () => {
    it.each(sampleFiles.map(f => [basename(f), f]))(
        '%s → every entity line matches #N=TYPE(...);',
        (_name, filePath) => {
            const result = getCachedConversion(filePath as string);
            if (!result) return;

            // Extract DATA section
            const dataStart = result.step.indexOf('DATA;');
            const dataEnd = result.step.indexOf('ENDSEC;', dataStart);
            const dataSection = result.step.substring(dataStart + 5, dataEnd).trim();

            if (dataSection.length === 0) return;

            const entityPattern = /^#\d+=[\w(),.'#*$ ;E+-]+$/;
            const lines = dataSection.split('\n').filter(l => l.trim().length > 0);
            for (const line of lines) {
                expect(line).toMatch(/^#\d+=/);
                expect(line.endsWith(';')).toBe(true);
            }
        },
    );
});

// ── Skip notice ──────────────────────────────────────────────────────────────

if (!hasSamples) {
    describe('STEP conversion integration tests', () => {
        it('are SKIPPED — run `npm run download-samples` first', () => {
            console.log(
                '\n  ℹ  Samples not found. Run `npm run download-samples` first.\n',
            );
        });
    });
}
