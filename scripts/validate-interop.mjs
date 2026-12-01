#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

function boxCoordinates(body) {
    const coordinates = [...(body.bbox?.min ?? []), ...(body.bbox?.max ?? [])];
    return coordinates.length === 6 && coordinates.every(Number.isFinite) ? coordinates : null;
}

function compareBody(actual, expected, label) {
    const failures = [];
    if (typeof expected.closed !== 'boolean' || actual.closed !== expected.closed) {
        failures.push(`${label}: closedness differs or is unavailable`);
    }
    if (!Number.isInteger(expected.faces) || actual.faces !== expected.faces) {
        failures.push(`${label}: face count differs (${actual.faces} / ${expected.faces})`);
    }
    for (const [quantity, relativeTolerance] of [['area_mm2', 1e-3], ['volume_mm3', 1e-4]]) {
        if (quantity === 'volume_mm3' && expected.closed !== true) continue;
        if (!Number.isFinite(actual[quantity]) || !Number.isFinite(expected[quantity])) {
            failures.push(`${label}: ${quantity} is unavailable`);
        } else if (Math.abs(actual[quantity] - expected[quantity]) > Math.max(1e-6, Math.abs(expected[quantity]) * relativeTolerance)) {
            failures.push(`${label}: ${quantity} differs (${actual[quantity]} / ${expected[quantity]})`);
        }
    }
    const actualBox = boxCoordinates(actual);
    const expectedBox = boxCoordinates(expected);
    if (!actualBox || !expectedBox) {
        failures.push(`${label}: bounding box is unavailable`);
    } else {
        const diagonal = Math.hypot(...expectedBox.slice(3).map((value, index) => value - expectedBox[index]));
        const tolerance = Math.max(0.01, diagonal * 2e-4);
        if (actualBox.some((value, index) => Math.abs(value - expectedBox[index]) > tolerance)) {
            failures.push(`${label}: bounding box differs by more than ${tolerance} mm`);
        }
    }
    return failures;
}

export function compareMeasurements(actual, expected) {
    const failures = [];
    if (!Array.isArray(actual.bodies) || !Array.isArray(expected.bodies) || expected.bodies.length === 0) {
        return ['body measurements are missing or the reference has no bodies'];
    }
    if (actual.body_count !== actual.bodies.length || expected.body_count !== expected.bodies.length) {
        failures.push('body counts do not match their measurements');
    }
    if (actual.bodies.length !== expected.bodies.length) {
        failures.push(`body count differs (${actual.bodies.length} / ${expected.bodies.length})`);
    }
    const remaining = new Set(actual.bodies.keys());
    for (const [index, referenceBody] of expected.bodies.entries()) {
        const candidates = [...remaining].map(candidate => ({
            candidate,
            failures: compareBody(actual.bodies[candidate], referenceBody, `body ${index + 1}`),
        })).sort((left, right) => left.failures.length - right.failures.length);
        const best = candidates[0];
        if (!best) {
            failures.push(`body ${index + 1}: missing`);
            continue;
        }
        remaining.delete(best.candidate);
        failures.push(...best.failures);
    }
    return failures;
}

function measure(cli, file, timeout) {
    const result = spawnSync(cli, ['eval', file], {
        encoding: 'utf8',
        timeout,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
    });
    if (result.error) throw new Error(`Cannot measure ${path.basename(file)}: ${result.error.message}`);
    if (result.status !== 0) {
        throw new Error(`STEP import failed for ${path.basename(file)}: ${result.stderr.trim() || `exit ${result.status}, signal ${result.signal}`}`);
    }
    return JSON.parse(result.stdout);
}

async function main() {
    const { values } = parseArgs({ options: {
        samples: { type: 'string', default: process.env.NIST_SAMPLES_DIR ?? fileURLToPath(new URL('../downloads/nist/NIST-FTC-CTC-PMI-CAD-models', import.meta.url)) },
        solidcraft: { type: 'string', default: process.env.SOLIDCRAFT_CLI ?? 'solidcraft-cli' },
        filter: { type: 'string', default: '' },
        topology: { type: 'string', default: 'inferred' },
        timeout: { type: 'string', default: '60000' },
        report: { type: 'string' },
    } });
    const timeout = Number(values.timeout);
    if (!['inferred', 'native'].includes(values.topology)) throw new Error('--topology must be inferred or native.');
    if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new Error('--timeout must be a positive number of milliseconds.');
    const nativeDirectory = path.join(values.samples, 'SolidWorks MBD 2018');
    if (!existsSync(nativeDirectory)) throw new Error(`Set --samples or NIST_SAMPLES_DIR to the NIST model directory containing "SolidWorks MBD 2018".`);
    const files = readdirSync(nativeDirectory).filter(file => /\.sldprt$/i.test(file) && file.toLowerCase().includes(values.filter.toLowerCase())).sort();
    if (files.length === 0) throw new Error('No SolidWorks parts match the requested directory and filter.');
    const { convertSldprtToStep } = await import('../dist/step/convertSldprtToStep.js');
    const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'open-sld-interop-'));
    const results = [];
    try {
        for (const file of files) {
            const result = { file, passed: false, failures: [] };
            try {
                const converted = convertSldprtToStep(readFileSync(path.join(nativeDirectory, file)), file, { topology: values.topology });
                if (!converted) throw new Error('No Parasolid geometry was extracted.');
                const generatedFile = path.join(temporaryDirectory, file.replace(/\.sldprt$/i, '.step'));
                writeFileSync(generatedFile, converted.step);
                const referenceName = file.replace(/_sw\d+\.sldprt$/i, '.stp');
                const referenceFile = path.join(values.samples, /_ctc_/i.test(file) ? 'CTC Definitions' : 'FTC Definitions', referenceName);
                if (!existsSync(referenceFile)) throw new Error(`Reference STEP not found: ${referenceFile}`);
                result.reference = measure(values.solidcraft, referenceFile, timeout);
                result.generated = measure(values.solidcraft, generatedFile, timeout);
                result.failures = compareMeasurements(result.generated, result.reference);
                result.passed = result.failures.length === 0;
            } catch (error) {
                result.failures.push(error instanceof Error ? error.message : String(error));
            }
            results.push(result);
            console.log(`${result.passed ? 'PASS' : 'FAIL'} ${file}${result.failures.length ? `: ${result.failures.join('; ')}` : ''}`);
        }
    } finally {
        rmSync(temporaryDirectory, { recursive: true, force: true });
    }
    const passed = results.filter(result => result.passed).length;
    console.log(`${passed}/${results.length} parts meet the interoperability checks.`);
    if (values.report) writeFileSync(values.report, JSON.stringify({ topology: values.topology, passed, total: results.length, results }, null, 2));
    process.exitCode = passed === results.length ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    });
}