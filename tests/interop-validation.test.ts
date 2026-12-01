import { compareMeasurements } from '../scripts/validate-interop.mjs';

function measurement() {
    return {
        body_count: 1,
        bodies: [{
            closed: true,
            faces: 6,
            area_mm2: 6,
            volume_mm3: 1,
            bbox: { min: [0, 0, 0], max: [1, 1, 1] },
        }],
    };
}

describe('interoperability measurements', () => {
    it('accepts equal independently imported geometry', () => {
        expect(compareMeasurements(measurement(), measurement())).toEqual([]);
    });

    it('rejects empty results instead of counting them as success', () => {
        expect(compareMeasurements({ body_count: 0, bodies: [] }, measurement()).length).toBeGreaterThan(0);
        expect(compareMeasurements(measurement(), { body_count: 0, bodies: [] }).length).toBeGreaterThan(0);
    });

    it('rejects open geometry even when the reported aggregate volume would be zero', () => {
        const actual = measurement();
        actual.bodies[0].closed = false;
        actual.bodies[0].volume_mm3 = 0;
        expect(compareMeasurements(actual, measurement())).toContain('body 1: closedness differs or is unavailable');
    });

    it('rejects missing faces and non-finite quantities', () => {
        const actual = measurement();
        actual.bodies[0].faces = 4;
        actual.bodies[0].volume_mm3 = NaN;
        expect(compareMeasurements(actual, measurement())).toContain('body 1: face count differs (4 / 6)');
        expect(compareMeasurements(actual, measurement())).toContain('body 1: volume_mm3 is unavailable');
    });

    it('checks both ends of the bounding box', () => {
        const actual = measurement();
        actual.bodies[0].bbox.min[0] = -1;
        expect(compareMeasurements(actual, measurement()).some((failure: string) => failure.includes('bounding box differs'))).toBe(true);
    });

    it('applies distinct area and volume relative tolerances', () => {
        const actual = measurement();
        actual.bodies[0].area_mm2 += 0.003;
        actual.bodies[0].volume_mm3 += 0.00005;
        expect(compareMeasurements(actual, measurement())).toEqual([]);
        actual.bodies[0].volume_mm3 += 0.001;
        expect(compareMeasurements(actual, measurement()).some((failure: string) => failure.includes('volume_mm3 differs'))).toBe(true);
    });

    it('matches bodies without depending on imported names or order', () => {
        const expected = measurement();
        expected.bodies.push({ ...measurement().bodies[0], volume_mm3: 5 });
        expected.body_count = 2;
        const actual = { body_count: 2, bodies: [...expected.bodies].reverse() };
        expect(compareMeasurements(actual, expected)).toEqual([]);
    });
});