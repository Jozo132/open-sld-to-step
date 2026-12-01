# open-sld-to-step
A clean-room, open-source Node.js / TypeScript library for reading SolidWorks `.SLDPRT` containers, extracting embedded Parasolid streams, and exporting experimental STEP AP214 geometry.

## Interoperability Status

The default parser reconstructs geometry heuristically. An opt-in native TypeScript path decodes schema-framed partition records, body/shell/face ownership, loop chains, paired fins, shared edges, analytic trims, and spatial NURBS. It contains direct ports of selected cadmpeg algorithms, with upstream sources, revision, licenses, and modifications credited in [NOTICE](NOTICE). It does not invoke or require a cadmpeg executable. Neither path yet provides cadmpeg-level SolidWorks coverage or configuration selection. A successful conversion alone is not a guarantee of an equivalent solid.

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
- Native WORLD/body/shell/region ownership, separate bodies, reciprocal fin pairs, terminal vertices, and ordered boundary cycles. Line, circle, and ellipse edge geometry retain their native identities, senses, coordinates, and parameter frames. Ellipse radii are validated in source order, never silently swapped.
- Plane, cylinder, signed-angle circular cone (including a zero reference radius at its apex), sphere, and torus parameters. Negative cone angles retain their native evaluation frame and export exactly by reversing the STEP axis. Complete circle and ellipse rings without native vertices receive a shared STEP anchor on the existing curve; their geometry is not approximated by a polygon.
- Single-vertex trim loops, such as cone poles, remain `VERTEX_LOOP` records with no invented zero-length edges. Edge loops preserve holes and closed rings. Bounds remain `FACE_BOUND` when the source does not designate an outer loop; list order is not used to invent one. A declared solid must also pass the topological closure check before export.
- Spatial polynomial and rational B-spline curves and tensor-product surfaces. Native homogeneous controls are dehomogenized before conversion to millimetres; weights, U-major surface ordering, knot multiplicities, and periodicity are preserved. Degrees are capped at 25 and control counts at 100,000 per carrier. Rational geometry uses standard STEP complex entities, not polynomial placeholders.
- Stored intersection charts with 2-4096 points, referenced limit endpoints, and native chord-length parameters. Negative parameter scales reverse controls and knots together. Eligible charts are refined onto analytic and NURBS supports as bounded adaptive cubic splines, preserving their source parameter domain and original chordal-error admission. Uniquely resolved blend-bound records use complementary source-ordered contact tracks from the fitted face boundary; auxiliary or ambiguous blend caches are not guessed. Whole vertexless rings can reuse an existing rational contact track after closure, source-distance and single-winding admission, retaining the source winding and parameter bounds. Tracks used as blend spines, bounded-curve bases or swept profiles are excluded from this parameter remapping. Closed clamped spline rings share their stored endpoint; open or unclamped splines are never closed by guessing an anchor.
- Chartless analytic intersections with distinct supported limit endpoints use bounded tangent-predictor/Newton-corrector tracing followed by cubic refinement. Ambiguous coincident-end rings are rejected. Curve-fit error metadata is not a proof of solid equivalence.
- Constant-radius rolling-ball blend constructions over supported carriers use adaptive rational patches, contact-radius admission, an offset-plane center fallback, and face-vertex checks. Rational support inversion uses homogeneous quotient-rule derivatives, guarded curvature corrections, active finite boundaries, and explicitly periodic seam wrapping. Complex support-pair and nested-blend branches remain unfinished. NURBS evaluation uses the MIT-licensed `nurbs` math package; no conversion executable is invoked.
- Verified native offsets retain their signed distance and basis as `OFFSET_SURFACE`. Linear extrusions and revolutions retain exact profile references as standard STEP swept surfaces rather than sampled meshes.
- Native trimmed-curve wrappers validate stored parameters and endpoints against exact basis curves, including metre-valued line parameters. Polynomial and rational planar pcurves lift exactly into 3D while preserving knots and weights. Nonplanar pcurves on cylinders, cones, spheres, tori and NURBS supports use a bounded cubic fit in the original curve parameter, with native UV units, source-knot corners, support-knot admission and fit metadata. Angular and periodic-NURBS winding guards prevent fixed-probe aliasing; unresolved fits are rejected at the 4096-span or minimum-span limit. This sampled fit admission is not a certified geometric error bound.
- Multiple individually validated native shells are preserved as a surface model without guessing an outer shell or cavity ownership.

Native mode still rejects assemblies, configuration/Deltas selection, natural trim loops, fin-specific parameter curves, pcurves on offset/swept or general procedural supports, unsupported complex blend branches, and degenerate cones. Cavity-solid export remains unfinished; preserving multiple shells does not establish their nesting. Shared geometric-owner association lists are supported, not treated as transforms. This is not full cadmpeg feature parity. See [LEGAL.md](LEGAL.md) and [NOTICE](NOTICE) for provenance.

### Recovered Intersection UV Caches

`readNativeIntersectionUv(curve, records.nodes)` inspects a type-38 intersection node from `readNativeRecords`. This local clean-room recovery links its embedded `intersection_data` extension to type 204, its chart, both support surfaces, and its limits. It does not change geometry fitting or STEP output.

| `uv_type` | One Sample Row |
|-----------|----------------|
| `2` | `[u0, v0]` on the first support |
| `3` | `[u1, v1]` on the second support |
| `4` | `[u0, v0, u1, v1]` on both supports |

For `N` chart points, the cache contains `N` sample rows plus one row for each type-`T` limit: a start-limit row precedes the chart rows and an end-limit row follows them. The returned `chartSamples`, `startLimit` and `endLimit` preserve native chart order, raw surface parameters and angular winding. They are not millimetre-scaled, unwrapped, clamped to knot domains, or reversed to follow exported edge senses. Missing caches and unobserved encodings remain undecoded; inconsistent supported layouts throw `NativeReadError`. Chart counts are capped at 4096.

The public NIST corpus contains 129 such records: 75 `LL`, 24 `HH`, 14 `LT` and 16 `TT` limit pairs. The decoder's UVs reconstruct chart points in 180 evaluable analytic/NURBS support-side checks (maximum residual about `3.55e-10 mm`) and limit endpoints in 52 checks (about `1.15e-13 mm`), using only an evaluation-time roundoff margin at finite NURBS boundaries. These are sample-position checks, not a proof of continuous trim equivalence. General procedural support evaluation remains unverified.

The same graph investigation found that all 10,394 fins have null curve references. It also explained 14 FTC_10 intersection/face support-ID mismatches through distinct analytic carriers with byte-identical geometric fields. Such copies retain their identities; equal equations are not evidence that topology or parameter consumers may be merged.

Reproduce the record-link and numerical checks after building:

```sh
node scripts/investigate216.mjs "/path/to/NIST-FTC-CTC-PMI-CAD-models"
node scripts/investigate217.mjs "/path/to/NIST-FTC-CTC-PMI-CAD-models"
```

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

The inferred baseline meets these checks for **0/11 parts**. Native mode meets them for **5/11 parts: CTC_01, FTC_06, FTC_08, FTC_09, and FTC_11**, without changing the gate's tolerances. Support-aware chart refinement makes CTC_01 import as a closed 139-face solid. FTC_07 matches closedness, area, volume and bounds but has 272 faces versus 269 in the reference; FTC_10 similarly has 206 versus 214 faces.

CTC_02 now imports as a closed solid, retaining all 488 native faces in the kernel. Reusing verified rational blend-contact rings repairs the two independently rejected face definitions. Its measured volume differs from the reference's principal solid by about 0.0000283%, and area and bounds also meet the existing geometry tolerances. It still fails the whole-document gate: the reference includes an additional open sheet and its principal solid has different face partitioning (493 measured faces versus 487). CTC_04 and CTC_05 likewise have additional reference sheets; these are not silently discarded by the gate.

CTC_03 still fails reference volume. A comparison-only export from upstream cadmpeg at the revision in NOTICE produces the same volume and area as this implementation to numerical precision. Its native vertices also differ measurably from the supplied reference, so this discrepancy is not resolved by inventing coordinate corrections. All eleven embedded node sequences frame through their terminators. These results are not comparable to the historical entity-similarity score, which never established solid interoperability, and matching a fixture set does not establish full implementation parity.

A separate comparison against that upstream cadmpeg revision, measured through the same SolidCraft executable and unchanged measurement checks, matches 9/11 outputs. The two differing outputs are CTC_02 and FTC_07: this implementation imports both as closed solids, while upstream's exports import open. All eleven TypeScript outputs therefore import closed in this fixture set. This comparison does not replace the stricter NIST-reference gate, establish full format coverage, or add a cadmpeg runtime dependency.

Set `NIST_SAMPLES_DIR` to the same external directory to enable the existing native-file integration tests without copying fixtures. It also supplies the validation command's default `--samples` value. `SOLIDCRAFT_CLI` supplies its default executable path and enables synthetic kernel tests for cone poles and signed angles, elliptical-cylinder trims, NURBS geometry, rolling-ball blends, chartless trims, signed offsets, sweeps, revolutions, bounded curves, and planar/nonplanar pcurves. The kernel is a test tool only, not a conversion backend.

## SolidWorks Coverage Roadmap

1. Complete support-pair/nested blends, offset/swept and general procedural pcurve supports, procedural-support intersections, natural boundaries, and explicit parametric-range handling in the opt-in TypeScript core. Preserve attribution and verify each port independently; do not replace the implementation with an external conversion backend.
2. Resolve multi-shell/cavity ownership, trailing Deltas, and configuration membership without selecting a body or saved state heuristically.
3. Investigate the remaining geometric mismatch and verify edge-to-surface consistency, orientation, and geometric closure against independent measurements.
4. Make the full independent NIST gate pass before changing the default; expand synthetic configuration and legacy-container coverage. Retain the clean-room provenance rules in `LEGAL.md`.

## Performance Tracking

`performance-results.md` is a tracked artifact generated from the compare-all summary table. It is intentionally committed so benchmark changes show up in normal git diffs.

Its weighted entity-matching score is a diagnostic similarity measure, not the percentage of correct parts. It does not certify STEP syntax, closed solids, orientation, or volume. Use the independent interoperability gate alongside it.

## Test Runner

The npm test scripts are Bun-first. Jest remains wired in only as the internal fallback used by `scripts/run-tests.mjs` when Bun is not installed. The wrapper also keeps Bun output compact for non-watch runs: success prints only a final OK summary, while failures drop pass/skip noise and keep the error details. `npm run test:bun` still gives you raw Bun output. On this Windows workspace, the current suite completes in about 5.6s under Bun versus roughly 33s under Jest.
