#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { convertSldprtToStep } from '../dist/step/convertSldprtToStep.js';

const [part, reference] = process.argv.slice(2);
if (!part || !reference) throw new Error('Usage: node scripts/investigate214.mjs part.SLDPRT reference.stp');
const converted = convertSldprtToStep(readFileSync(part), 'probe.step', { topology: 'native' });
if (!converted) throw new Error('No native model found.');
const text = readFileSync(reference, 'utf8');
const scale = /CONVERSION_BASED_UNIT\s*\(\s*'INCH'/i.test(text) ? 25.4 : 1;
const entities = new Map([...text.matchAll(/#(\d+)\s*=\s*([A-Z_0-9]+)\s*\(([\s\S]*?)\)\s*;/g)]
    .map(match => [Number(match[1]), { type: match[2], args: match[3] }]));
const references = args => [...args.matchAll(/#(\d+)/g)].map(match => Number(match[1]));
const coordinates = entity => entity.args.match(/\(([^()]*)\)/)?.[1].split(',').map(value => Number(value) * scale);
const points = [...entities].filter(([, entity]) => entity.type === 'VERTEX_POINT').map(([id, entity]) => {
    const point = entities.get(references(entity.args).at(-1));
    return { id, point: point?.type === 'CARTESIAN_POINT' ? coordinates(point) : undefined };
}).filter(value => value.point?.length === 3 && value.point.every(Number.isFinite));
const nativeVertices = converted.model.vertices.filter(vertex => vertex.id > 0);
const errors = nativeVertices.map(vertex => {
    const point = [vertex.position.x, vertex.position.y, vertex.position.z];
    const candidates = points.map(other => ({ reference: other.id, point: other.point,
        distance: Math.hypot(...point.map((value, axis) => value - other.point[axis])) })).sort((first, second) => first.distance - second.distance);
    return { native: vertex.id, nativePoint: point, ...candidates[0] };
}).sort((first, second) => second.distance - first.distance);
console.log(JSON.stringify({ scale, nativeVertices: nativeVertices.length, syntheticSeamsExcluded: converted.model.vertices.length - nativeVertices.length, referenceVertices: points.length,
    within20Micrometres: errors.filter(error => error.distance <= 0.02).length,
    aboveDeclared20Nanometres: errors.filter(error => error.distance > 0.00002).length,
    meanDistanceMm: errors.reduce((sum, error) => sum + error.distance, 0) / errors.length, worst: errors.slice(0, 6) }, null, 2));