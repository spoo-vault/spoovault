import { test, describe, it } from 'vitest';
import { index } from './index';

describe('index', () => {
  it('should export the index', () => {
    expect(index).toBe('index');
  });
});
