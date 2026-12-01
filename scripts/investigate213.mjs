#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { convertSldprtToStep } from '../dist/step/convertSldprtToStep.js';
import { ParasolidToStepMapper } from '../dist/step/ParasolidToStepMapper.js';

const [file, prefix = '/tmp/open-sld-ctc02-diagnostic', mode] = process.argv.slice(2);
if (!file) throw new Error('Usage: node scripts/investigate213.mjs part.SLDPRT [output-prefix]');
const converted = convertSldprtToStep(readFileSync(file), 'diagnostic.step', { topology: 'native' });
if (!converted) throw new Error('No native model found.');
const mappings = [];
for (const [type, records, kind] of [['ADVANCED_FACE', converted.model.faces, 'FACE'], ['EDGE_CURVE', converted.model.edges, 'EDGE']]) {
    const entities = converted.entities.filter(entity => entity.type === type);
    if (entities.length !== records.length) throw new Error(`Unresolved ${kind} correspondence.`);
    for (let index = 0; index < records.length; index++) {
        const label = `NATIVE_${kind}_${records[index].id}`;
        entities[index].attrs = entities[index].attrs.replace(/^''/, `'${label}'`);
        mappings.push({ kind, native: records[index].id, step: entities[index].id });
    }
}
writeFileSync(`${prefix}.step`, ParasolidToStepMapper.toStepFile(converted.entities));
writeFileSync(`${prefix}.json`, JSON.stringify({ model: converted.model, mappings }, null, 2));
console.log(JSON.stringify({ prefix, faces: converted.model.faces.length, edges: converted.model.edges.length }));
if (mode === '--faces') {
    const model = converted.model;
    const results = [];
    for (const face of model.faces) {
        const surface = model.surfaces.find(surface => surface.id === face.surface);
        if (!['bspline', 'torus'].includes(surface.surfaceType)) continue;
        const loops = model.loops.filter(loop => [face.outerLoop, ...face.innerLoops].includes(loop.id));
        const edges = model.edges.filter(edge => loops.some(loop => loop.edges.includes(edge.id)));
        const vertices = model.vertices.filter(vertex => edges.some(edge => edge.startVertex === vertex.id || edge.endVertex === vertex.id) || loops.some(loop => loop.vertex === vertex.id));
        const shell = model.shells.find(shell => shell.faces.includes(face.id));
        const body = model.bodies.find(body => body.shells.includes(shell.id));
        const subset = { bodies: [{ ...body, shells: [shell.id] }], shells: [{ ...shell, faces: [face.id], closed: false }],
            faces: [face], loops, edges, vertices, surfaces: [surface], curves: model.curves.filter(curve => edges.some(edge => edge.curve === curve.id)) };
        const output = `${prefix}-face-${face.id}.step`;
        writeFileSync(output, ParasolidToStepMapper.toStepFile(new ParasolidToStepMapper().mapModel(subset)));
        try {
            const measured = JSON.parse(execFileSync(process.env.SOLIDCRAFT_CLI ?? '/home/user/.local/bin/solidcraft-cli', ['eval', output],
                { encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024 }));
            results.push({ face: face.id, surface: surface.id, type: surface.surfaceType, source: surface.params.source,
                bodies: measured.bodies, timeline: measured.timeline });
        } catch (error) { results.push({ face: face.id, surface: surface.id, type: surface.surfaceType, error: error.message }); }
    }
    writeFileSync(`${prefix}-faces.json`, JSON.stringify(results, null, 2));
    console.log(JSON.stringify(results.map(result => ({ face: result.face, type: result.type, faces: result.bodies?.map(body => body.faces),
        area: result.bodies?.map(body => body.area_mm2), warning: result.timeline?.map(item => item.warning).filter(Boolean), error: result.error })), null, 2));
}