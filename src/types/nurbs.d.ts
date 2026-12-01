declare module 'nurbs' {
    interface Spline {
        domain: number[][];
        evaluate(output: number[], ...parameters: number[]): number[];
        evaluator(order: number | number[]): (output: number[], ...parameters: number[]) => number[];
    }
    export default function nurbs(options: {
        points: number[][] | number[][][];
        weights?: number[] | number[][];
        degree: number | number[];
        knots: number[][];
        boundary?: 'open' | 'closed' | 'clamped';
        checkBounds?: boolean;
    }): Spline;
}