#!/usr/bin/env node
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SldprtContainerParser } from '../dist/parser/SldprtContainerParser.js';
import { NativeCursor, readNativeRecords } from '../dist/parser/ParasolidNativeReader.js';

const [samples, output = '/tmp/open-sld-record-links.json'] = process.argv.slice(2);
if (!samples) throw new Error('Usage: node scripts/investigate216.mjs NIST-samples [report]');
const directory = join(samples, 'SolidWorks MBD 2018');
const reports = [];
const increment = (map, key) => { map[key] = (map[key] ?? 0) + 1; };
for (const file of readdirSync(directory).filter(file => /\.sldprt$/i.test(file)).sort()) {
    const extraction = SldprtContainerParser.extractParasolid(readFileSync(join(directory, file)));
    if (!extraction) throw new Error(`No Parasolid section in ${file}`);
    const { nodes, schema } = readNativeRecords(extraction.data);
    const references = (node, name) => {
        const field = node?.fields.get(name);
        if (field?.type !== 'p') return [];
        const cursor = new NativeCursor(field.bytes);
        return Array.from({ length: field.count }, () => cursor.reference());
    };
    const describe = id => {
        const node = nodes.get(id);
        return { id, kind: node?.kind, refs: node && Object.fromEntries([...node.fields]
            .filter(([, field]) => field.type === 'p').map(([name]) => [name, references(node, name)])),
        scalars: node && Object.fromEntries([...node.fields].filter(([, field]) => field.count === 1 && field.type !== 'p')
            .map(([name]) => [name, node.scalar(name)]).filter(([, value]) => value !== undefined)) };
    };
    const equalGeometryFields = (first, second) => {
        if (!first || !second || first.kind !== second.kind || ![50, 51, 52, 53, 54].includes(first.kind)) return false;
        const fields = [...first.fields].filter(([name, field]) => name !== 'node_id' && field.type !== 'p');
        const other = [...second.fields].filter(([name, field]) => name !== 'node_id' && field.type !== 'p');
        return fields.length === other.length && fields.every(([name, field]) => {
            const match = second.fields.get(name);
            return match?.type === field.type && match.count === field.count && match.bytes.equals(field.bytes);
        });
    };
    const report = { file, schema, kinds: {}, finCurves: {}, intersectionPairs: {}, carrierCopies: [], exceptions: [], dataRecords: [] };
    for (const node of nodes.values()) {
        increment(report.kinds, node.kind);
        if (node.kind === 17) {
            const edge = nodes.get(node.reference('edge'));
            const curve = node.reference('curve');
            const status = curve === 1 ? 'null' : curve === edge?.reference('curve') ? 'edge-alias' : `distinct-${nodes.get(curve)?.kind}`;
            increment(report.finCurves, status);
            if (curve !== 1 && curve !== edge?.reference('curve') && report.exceptions.length < 20) report.exceptions.push({ fin: describe(node.index), edge: describe(edge?.index) });
        }
        if (node.kind === 16) {
            const curve = nodes.get(node.reference('curve'));
            if (curve?.kind !== 38) continue;
            const fin = nodes.get(node.reference('halfedge'));
            const other = nodes.get(fin?.reference('other'));
            const faces = [fin, other].map(use => nodes.get(nodes.get(use?.reference('loop'))?.reference('face')));
            const surfaces = faces.map(face => face?.reference('surface'));
            const supports = references(curve, 'surface');
            const matches = supports.map(support => surfaces.map(surface => support === surface ? 'direct' :
                nodes.get(support)?.kind === 59 && nodes.get(support).reference('blend') === surface ? 'blend-bound' :
                equalGeometryFields(nodes.get(support), nodes.get(surface)) ? 'equal-geometry-fields' : null));
            for (let side = 0; side < supports.length; side++) for (let adjacent = 0; adjacent < surfaces.length; adjacent++) {
                if (matches[side][adjacent] === 'equal-geometry-fields') report.carrierCopies.push({ edge: node.index, curve: curve.index,
                    support: supports[side], face: faces[adjacent].index, faceSurface: surfaces[adjacent] });
            }
            const paired = matches[0]?.[0] && matches[1]?.[1] || matches[0]?.[1] && matches[1]?.[0];
            const signature = paired ? matches.flat().filter(Boolean).sort().join('+') : 'unmatched';
            increment(report.intersectionPairs, signature);
            if (!paired && report.exceptions.length < 20) report.exceptions.push({ edge: node.index, curve: describe(curve.index),
                faces: faces.map(face => ({ id: face?.index, surface: describe(face?.reference('surface')) })), supports: supports.map(describe) });
        }
        if (node.kind === 204 && report.dataRecords.length < 3) report.dataRecords.push(describe(node.index));
    }
    reports.push(report);
    console.log(JSON.stringify({ file, fins: report.finCurves, intersections: report.intersectionPairs, intersectionData: report.kinds[204] ?? 0 }));
}
writeFileSync(output, JSON.stringify(reports, null, 2));
console.log(`Detailed cross-reference evidence saved to ${output}`);