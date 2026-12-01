# open-sld-to-step
A clean-room, open-source Node.js / TypeScript library for reading SolidWorks `.SLDPRT` containers, extracting embedded Parasolid streams, and exporting experimental STEP AP214 geometry.

## Interoperability Status

The default parser reconstructs geometry heuristically. An opt-in native path now decodes schema-framed partition records, body/shell/face ownership, loop chains, paired fins, shared edges, and analytic trim geometry. Neither path provides cadmpeg-level SolidWorks coverage or configuration selection. A successful conversion alone is not a guarantee of an equivalent solid.

Inferred shells are exported as `OPEN_SHELL` within `SHELL_BASED_SURFACE_MODEL`, not as unverified solids. The mapper emits a solid only for a single shell explicitly marked closed whose loop traversal, references, opposite edge uses, and connectivity pass `isShellTopologicallyClosed`. This check is necessary but does not prove that curves lie on their surfaces or that the geometry encloses the intended volume. Multiple shells are preserved as a surface model without guessing cavity ownership.

The STEP writer uses standard complex context records, millimetre/radian units, orthogonal placement frames, and stored edge senses. Correct serialization is separate from correct native decoding.

Unsupported curve/surface types and incomplete line definitions throw descriptive errors instead of fabricating placeholder B-splines. A caller that accepts arbitrary input should handle conversion errors as well as a `null` extraction result.

## Native Topology Mode

```ts
import { convertSldprtToStep } from 'open-sld-to-step';

const result = convertSldprtToStep(buffer, 'part.stp', { topology: 'native' });
```

Native mode is strict: it never falls back to inferred vertices, convex hulls, or reconstructed holes. Omitting the option, or choosing `topology: 'inferred'`, retains the existing default. `parseNativeTopology(parasolidBuffer)` exposes the native model directly; `readNativeRecords(parasolidBuffer)` exposes the framed nodes and their named fields.

Supported native decoding includes:

- Neutral-binary base schemas 11004 and 13006, embedded first-use schema edits, custom metadata types, variable fields, and short/extended references. Input is capped at 64 MiB and 200,000 nodes, with checked field extents and truncation failures.
- Native WORLD/body/shell/region ownership, separate bodies, reciprocal fin pairs, terminal vertices, and ordered boundary cycles. Line and circle edge geometry retain their native identities, senses, coordinates, and parameter frames.
- Plane, cylinder, positive-angle cone, sphere, and torus parameters. Complete circle rings without native vertices receive a shared STEP anchor on the existing circle; their geometry is not approximated by a polygon.
- All native boundary loops, including holes and periodic rings. Bounds remain `FACE_BOUND` when the source does not designate an outer loop; list order is not used to invent one. A declared solid must also pass the topological closure check before export.

Native mode currently rejects assemblies, multi-shell bodies/cavities, vertex-only or natural trim loops, fin-specific parameter curves, ellipse/intersection/NURBS edge curves, unsupported surfaces, signed/degenerate cones, and trailing Deltas sections. Shared geometric-owner association lists are supported, not treated as transforms. General pcurve and explicit parametric-range decoding remain unfinished. See `LEGAL.md` for the open-source schema provenance.

## Commands

| Command | Purpose |
|---------|---------|
| `npm test` | Prefer Bun for the test suite when available, otherwise fall back to Jest; refreshes `performance-results.md` afterward |
| `npm run test:bun` | Run the full suite explicitly with Bun |
| `npm run test:watch` | Run the suite in watch mode with Bun first, then Jest only if Bun is unavailable |
| `npm run test:integration` | Run only `brep-extraction.test.ts` with the preferred runner |
| `npm run compare-all` | Compare generated STEP files against the NIST references, print only the summary and match-count tables, and rewrite `performance-results.md` |
| `npm run compare-all:verbose` | Compare generated STEP files against the NIST references, print the tables plus the full per-file report, and rewrite `performance-results.md` |
| `npm run validate:interop -- --samples "PATH"` | Build and compare generated NIST STEP files with their references through SolidCraft; exit nonzero when any part fails |

## External Geometry Validation

Install a SolidCraft release's `solidcraft-cli` and put it on `PATH`, or pass `--solidcraft "/path/to/solidcraft-cli"`. It is an optional validation tool, not a library runtime dependency. The sample directory must contain `SolidWorks MBD 2018`, `CTC Definitions`, and `FTC Definitions` from the public NIST model package.

```sh
npm run validate:interop -- --samples "/path/to/NIST-FTC-CTC-PMI-CAD-models" --report "/tmp/interop.json"
npm run validate:interop -- --samples "/path/to/NIST-FTC-CTC-PMI-CAD-models" --filter ftc_11
npm run validate:interop -- --samples "/path/to/NIST-FTC-CTC-PMI-CAD-models" --topology native --report "/tmp/native-interop.json"
```

The command reads samples in place, writes generated STEP files to a temporary directory, and removes those temporary files afterward. `--topology` selects `inferred` (default) or `native`. `--timeout` sets the per-import timeout in milliseconds (default 60000). `--report` retains the selected topology mode, generated and reference measurements, failures, and overall result as JSON. Missing references, failed imports, and unavailable measurements fail the check.

The gate compares body count, closedness, face count, area (relative tolerance `1e-3`), solid volume (`1e-4`), and bounding-box coordinates (within the larger of `0.01 mm` and `2e-4` of the reference diagonal). Body names and ordering need not match. Small absolute floors apply to area and volume comparisons. These checks are a regression gate, not a proof of geometric equivalence; the consumer's handling of the reference must also be considered.

The inferred baseline meets these checks for **0/11 parts**. Native mode meets them for **3/11 parts: FTC_08, FTC_09, and FTC_11**, without changing the gate's tolerances. FTC_11 imports as a closed six-face solid with volume approximately 5129.3859 mm3. CTC_03 resolves native topology but still fails the reference-volume check; the other seven parts stop at explicitly unsupported native features. All eleven embedded node sequences frame through their terminators. These results are not comparable to the historical entity-similarity score, which never established solid interoperability.

Set `NIST_SAMPLES_DIR` to the same external directory to enable the existing native-file integration tests without copying fixtures. It also supplies the validation command's default `--samples` value. `SOLIDCRAFT_CLI` supplies its default executable path.

## SolidWorks Coverage Roadmap

1. Extend the opt-in schema-framed native path to vertex-only trims, ellipses, intersection curves, and NURBS, including parameter ranges and pcurves.
2. Resolve multi-shell/cavity ownership, trailing Deltas, and configuration membership without selecting a body or saved state heuristically.
3. Investigate the remaining geometric mismatch and verify edge-to-surface consistency, orientation, and geometric closure against independent measurements.
4. Make the full independent NIST gate pass before changing the default; expand synthetic configuration and legacy-container coverage. Retain the clean-room provenance rules in `LEGAL.md`.

## Performance Tracking

`performance-results.md` is a tracked artifact generated from the compare-all summary table. It is intentionally committed so benchmark changes show up in normal git diffs.

Its weighted entity-matching score is a diagnostic similarity measure, not the percentage of correct parts. It does not certify STEP syntax, closed solids, orientation, or volume. Use the independent interoperability gate alongside it.

## Test Runner

The npm test scripts are Bun-first. Jest remains wired in only as the internal fallback used by `scripts/run-tests.mjs` when Bun is not installed. The wrapper also keeps Bun output compact for non-watch runs: success prints only a final OK summary, while failures drop pass/skip noise and keep the error details. `npm run test:bun` still gives you raw Bun output. On this Windows workspace, the current suite completes in about 5.6s under Bun versus roughly 33s under Jest.
