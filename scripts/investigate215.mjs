#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareMeasurements } from './validate-interop.mjs';

const [samples, cadmpeg, solidcraft, report = '/tmp/open-sld-native-parity-interop.json', output = '/tmp/open-sld-upstream-comparison.json'] = process.argv.slice(2);
if (!samples || !cadmpeg || !solidcraft) throw new Error('Usage: node scripts/investigate215.mjs samples cadmpeg solidcraft [interop-report] [output]');
const baseline = JSON.parse(readFileSync(report, 'utf8'));
if (baseline.topology !== 'native') throw new Error('Comparison requires a native-mode report.');
const directory = mkdtempSync(join(tmpdir(), 'open-sld-upstream-'));
const results = [];
try {
    for (const entry of baseline.results) {
        const target = join(directory, entry.file.replace(/\.sldprt$/i, '.step'));
        const conversion = spawnSync(cadmpeg, ['convert', join(samples, 'SolidWorks MBD 2018', entry.file), '-o', target],
            { encoding: 'utf8', timeout: 120_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
        const result = { file: entry.file, conversionStatus: conversion.status };
        if (conversion.error || !existsSync(target)) {
            result.error = conversion.error?.message ?? conversion.stderr.slice(-1000);
        } else {
            const measured = spawnSync(solidcraft, ['eval', target],
                { encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
            if (measured.status !== 0 || measured.error) result.error = measured.error?.message ?? measured.stderr.slice(-1000);
            else {
                result.upstream = JSON.parse(measured.stdout);
                result.generated = entry.generated;
                result.failures = compareMeasurements(entry.generated, result.upstream);
            }
        }
        results.push(result);
        console.log(`${result.error ? 'ERROR' : result.failures.length ? 'DIFF' : 'MATCH'} ${entry.file}: ${result.error ?? result.failures.join('; ')}`);
    }
} finally {
    rmSync(directory, { recursive: true, force: true });
}
writeFileSync(output, JSON.stringify({ comparisonOnly: true, cadmpeg, sourceReport: report, results }, null, 2));
console.log(`Upstream comparison saved to ${output}`);