import { expect } from 'vitest';
export const eq = (actual, expected) => expect(actual).toBe(expected);
export const same = (actual, expected) => expect(actual).toEqual(expected);
export const match = (actual, expected) => expect(actual).toMatchObject(expected);
