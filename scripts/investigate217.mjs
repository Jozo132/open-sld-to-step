#!/usr/bin/env node
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SldprtContainerParser } from '../dist/parser/SldprtContainerParser.js';
import { NativeCursor, readNativeRecords } from '../dist/parser/ParasolidNativeReader.js';
import { convertSldprtToStep } from '../dist/step/convertSldprtToStep.js';
import { expandedKnots } from '../dist/parser/ParasolidNativeEvaluation.js';
import { readNativeIntersectionUv } from '../dist/parser/ParasolidNativeIntersection.js';
import nurbs from 'nurbs';

const [samples, output = '/tmp/open-sld-intersection-uv.json'] = process.argv.slice(2);
if (!samples) throw new Error('Usage: node scripts/investigate217.mjs NIST-samples [report]');
const directory = join(samples, 'SolidWorks MBD 2018');
const results = [];
const nurbsEvaluators = new WeakMap();
const evaluable = surface => surface && ([50, 51, 52, 53, 54].includes(surface.kind) || nurbsEvaluators.has(surface));
const cross = (first, second) => [first[1] * second[2] - first[2] * second[1], first[2] * second[0] - first[0] * second[2], first[0] * second[1] - first[1] * second[0]];
const surfacePoint = (surface, [first, second]) => {
    if (nurbsEvaluators.has(surface)) return nurbsEvaluators.get(surface)([first, second]);
    const origin = surface.vector([53, 54].includes(surface.kind) ? 'centre' : 'pvec');
    const axis = surface.vector(surface.kind === 50 ? 'normal' : 'axis');
    const reference = surface.vector('x_axis');
    if (!origin || !axis || !reference || ![50, 51, 52, 53, 54].includes(surface.kind)) return undefined;
    const transverse = cross(axis, reference);
    if (surface.kind === 50) return origin.map((value, coordinate) => value + reference[coordinate] * first + transverse[coordinate] * second);
    let radius = surface.scalar('radius');
    let height = second;
    if (surface.kind === 52) radius += second * surface.scalar('sin_half_angle') / surface.scalar('cos_half_angle');
    if (surface.kind === 53) { height = radius * Math.sin(second); radius *= Math.cos(second); }
    if (surface.kind === 54) { height = surface.scalar('minor_radius') * Math.sin(second); radius = surface.scalar('major_radius') + surface.scalar('minor_radius') * Math.cos(second); }
    return origin.map((value, coordinate) => value + radius * (reference[coordinate] * Math.cos(first) + transverse[coordinate] * Math.sin(first)) + axis[coordinate] * height);
};
for (const file of readdirSync(directory).filter(file => /\.sldprt$/i.test(file)).sort()) {
    const extraction = SldprtContainerParser.extractParasolid(readFileSync(join(directory, file)));
    if (!extraction) throw new Error(`No Parasolid section in ${file}`);
    const { nodes } = readNativeRecords(extraction.data);
    let nativeModel;
    for (const curve of nodes.values()) {
        if (curve.kind !== 38) continue;
        const chart = nodes.get(curve.reference('chart'));
        const data = nodes.get(curve.reference('intersection_data'));
        const points = chart?.fields.get('hvec');
        const field = data?.fields.get('values');
        if (!points || !field || field.type !== 'f' || data.kind !== 204) continue;
        const decoded = readNativeIntersectionUv(curve, nodes);
        if (!decoded) throw new Error(`Observed UV cache ${data.index} was not decoded`);
        const count = points.count;
        const values = Array.from({ length: field.count }, (_, index) => field.bytes.readDoubleBE(index * 8));
        const cursor = new NativeCursor(curve.fields.get('surface').bytes);
        const supports = [nodes.get(cursor.reference()), nodes.get(cursor.reference())];
        for (const support of supports.filter(support => support?.kind === 124 && !nurbsEvaluators.has(support))) {
            nativeModel ??= convertSldprtToStep(readFileSync(join(directory, file)), 'uv-probe.step', { topology: 'native' }).model;
            const carrier = nativeModel.surfaces.find(surface => surface.id === support.index && surface.surfaceType === 'bspline');
            if (!carrier) continue;
            const params = carrier.params;
            const spline = nurbs({ points: params.controlPoints.map(row => row.map(point => [point.x, point.y, point.z])), weights: params.weights,
                degree: [params.uDegree, params.vDegree], knots: [expandedKnots(params.uKnots, params.uMultiplicities), expandedKnots(params.vKnots, params.vMultiplicities)], boundary: 'open', checkBounds: true });
            nurbsEvaluators.set(support, parameters => {
                const bounded = parameters.map((value, axis) => {
                    const [low, high] = spline.domain[axis];
                    if ([params.uPeriodic, params.vPeriodic][axis]) return low + ((value - low) % (high - low) + high - low) % (high - low);
                    const roundoff = Number.EPSILON * Math.max(1, Math.abs(low), Math.abs(high)) * 64;
                    if (value < low - roundoff || value > high + roundoff) throw new Error(`UV ${value} outside native support ${support.index} axis ${axis} domain [${low}, ${high}]`);
                    return Math.max(low, Math.min(high, value));
                });
                return spline.evaluate([], ...bounded).map(value => value / 1000);
            });
        }
        const layouts = [];
        for (const side of [0, 1]) {
            if (!evaluable(supports[side])) continue;
            const candidates = values.length === count * 4 ? [
                ['interleaved-pairs', index => values.slice(index * 4 + side * 2, index * 4 + side * 2 + 2)],
                ['support-blocks', index => values.slice(side * count * 2 + index * 2, side * count * 2 + index * 2 + 2)],
                ['coordinate-blocks', index => [values[(side * 2) * count + index], values[(side * 2 + 1) * count + index]]],
                ['interleaved-coordinates', index => [values[index * 4 + side], values[index * 4 + side + 2]]],
            ] : values.length === count * 2 ? [
                ['single-interleaved', index => values.slice(index * 2, index * 2 + 2)],
                ['single-blocked', index => [values[index], values[count + index]]],
            ] : [];
            if (side === 0 ? decoded.chartSamples[0].first : decoded.chartSamples[0].second) {
                candidates.unshift(['decoded', index => side === 0 ? decoded.chartSamples[index].first : decoded.chartSamples[index].second]);
            }
            const stride = data.scalar('uv_type') === 4 ? 4 : 2;
            const startExtra = nodes.get(curve.reference('start'))?.scalar('type') === 84 ? 1 : 0;
            const endExtra = nodes.get(curve.reference('end'))?.scalar('type') === 84 ? 1 : 0;
            if (values.length === (count + startExtra + endExtra) * stride) {
                candidates.unshift(['limit-bracketed', index => {
                    const offset = (index + startExtra) * stride + (stride === 4 ? side * 2 : 0);
                    return values.slice(offset, offset + 2);
                }]);
            }
            if (values.length > count * stride && values.length <= (count + 2) * stride && values.length % stride === 0) {
                candidates.unshift(['chart-prefix', index => {
                    const offset = index * stride + (stride === 4 ? side * 2 : 0);
                    return values.slice(offset, offset + 2);
                }]);
            }
            if (values.length === (count + 1) * stride) {
                for (let dropped = 0; dropped <= count; dropped++) candidates.push([
                    `extra-row-drop-${dropped}`, index => {
                        const row = index < dropped ? index : index + 1;
                        const offset = row * stride + (stride === 4 ? side * 2 : 0);
                        return values.slice(offset, offset + 2);
                    },
                ]);
            }
            for (const [layout, parameters] of candidates) {
                let maximumMm = 0;
                let sumMm = 0;
                for (let index = 0; index < count; index++) {
                    let point;
                    try { point = surfacePoint(supports[side], parameters(index)); }
                    catch { maximumMm = Infinity; sumMm = Infinity; break; }
                    const distance = Math.hypot(...point.map((value, coordinate) => (value - points.bytes.readDoubleBE(index * 24 + coordinate * 8)) * 1000));
                    maximumMm = Math.max(maximumMm, distance);
                    sumMm += distance;
                }
                layouts.push({ side, support: supports[side].index, kind: supports[side].kind, layout, maximumMm, meanMm: sumMm / count });
            }
        }
        layouts.sort((first, second) => first.maximumMm - second.maximumMm);
        const stride = data.scalar('uv_type') === 4 ? 4 : 2;
        const limits = ['start', 'end'].map(name => {
            const limit = nodes.get(curve.reference(name));
            const field = limit?.fields.get('hvec');
            return { id: limit?.index, type: limit?.scalar('type'), count: field?.count,
                point: field?.count ? [0, 1, 2].map(coordinate => field.bytes.readDoubleBE(coordinate * 8)) : undefined };
        });
        const trailingRows = Array.from({ length: Math.max(0, Math.floor(values.length / stride) - count) }, (_, index) => {
            const parameters = values.slice((count + index) * stride, (count + index + 1) * stride);
            const supportedSides = data.scalar('uv_type') === 2 ? [0] : data.scalar('uv_type') === 3 ? [1] : [0, 1];
            return { parameters, projections: supportedSides.filter(side => evaluable(supports[side])).map(side => {
                try {
                    const point = surfacePoint(supports[side], parameters.slice(stride === 4 ? side * 2 : 0, stride === 4 ? side * 2 + 2 : 2));
                    return { side, limitGapsMm: limits.map(limit => limit.point && Math.hypot(...point.map((value, coordinate) => (value - limit.point[coordinate]) * 1000))) };
                } catch (error) { return { side, error: error.message }; }
            }) };
        });
        const endpointRows = limits.flatMap((limit, index) => {
            if (limit.type !== 84) return [];
            const endpoint = index === 0 ? decoded.startLimit : decoded.endLimit;
            const parameters = [...(endpoint.first ?? []), ...(endpoint.second ?? [])];
            const supportedSides = data.scalar('uv_type') === 2 ? [0] : data.scalar('uv_type') === 3 ? [1] : [0, 1];
            return [{ end: index === 0 ? 'start' : 'end', parameters,
                projections: supportedSides.filter(side => evaluable(supports[side])).map(side => {
                    try {
                        const point = surfacePoint(supports[side], parameters.slice(stride === 4 ? side * 2 : 0, stride === 4 ? side * 2 + 2 : 2));
                        return { side, gapMm: Math.hypot(...point.map((value, coordinate) => (value - limit.point[coordinate]) * 1000)) };
                    } catch (error) { return { side, error: error.message }; }
                }) }];
        });
        results.push({ file, curve: curve.index, data: data.index, uvType: data.scalar('uv_type'), count, values: values.length,
            supports: supports.map(support => ({ id: support?.index, kind: support?.kind })),
            limits, trailingRows, endpointRows,
            chordalErrorMm: chart.scalar('chordal_error') * 1000, layouts });
    }
}
writeFileSync(output, JSON.stringify(results, null, 2));
const groups = new Map();
for (const row of results) {
    const key = `${row.file.match(/(?:ctc|ftc)_\d+/i)?.[0]} type${row.uvType} ${row.values / row.count}x`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
}
for (const [group, rows] of groups) console.log(JSON.stringify({ group, curves: rows.length, evaluated: rows.filter(row => row.layouts.length).length,
    winners: [...new Set(rows.flatMap(row => row.layouts.length ? [`side${row.layouts[0].side}:${row.layouts[0].layout}`] : []))],
    maximumBestResidualMm: Math.max(...rows.filter(row => row.layouts.length).map(row => row.layouts[0].maximumMm)),
    examples: rows.filter(row => row.layouts.length).slice(0, 1).map(row => ({ curve: row.curve, count: row.count, best: row.layouts.slice(0, 2) })) }));
const trailing = results.filter(row => row.trailingRows.length);
console.log(JSON.stringify({ extraRowRecords: trailing.length, zeroTrailingRows: trailing.filter(row => row.trailingRows.every(row => row.parameters.every(value => value === 0))).length,
    extraRowExamples: trailing.slice(0, 3).map(row => ({ file: row.file, curve: row.curve, limits: row.limits, tail: row.trailingRows })),
    unevaluatedSupportPairs: [...new Set(results.filter(row => !row.layouts.length).map(row => `uv${row.uvType}:${row.supports.map(support => support.kind).join('+')}`))] }));
const decodedChecks = results.flatMap(row => row.layouts.filter(layout => layout.layout === 'decoded').map(layout => ({ file: row.file, curve: row.curve, ...layout })));
const endpointChecks = results.flatMap(row => row.endpointRows.flatMap(endpoint => endpoint.projections.map(projection => ({ file: row.file, curve: row.curve, end: endpoint.end, ...projection }))));
const failures = [...decodedChecks.filter(check => !Number.isFinite(check.maximumMm) || check.maximumMm > 1e-8),
    ...endpointChecks.filter(check => check.error || !Number.isFinite(check.gapMm) || check.gapMm > 1e-8)];
console.log(JSON.stringify({ decodedCurves: results.length, decodedChecks: decodedChecks.length,
    maximumChartResidualMm: Math.max(...decodedChecks.map(check => check.maximumMm)), endpointChecks: endpointChecks.length,
    maximumEndpointResidualMm: Math.max(...endpointChecks.map(check => check.gapMm ?? Infinity)), failures }));
if (failures.length || results.length === 0) process.exitCode = 1;
console.log(`UV layout evidence saved to ${output}`);