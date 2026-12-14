import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('REQ-DS-01: Neutral Workspace DS v3.14.0 token contract', () => {
  const tokensCss = readFileSync(path.resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8');

  it('preserves canonical Dark and Light achromatic surface tokens and fixed role dimensions', () => {
    expect(tokensCss).toMatch(/:root\{[^}]*--surface-base:#161616/);
    expect(tokensCss).toMatch(/:root\{[^}]*--surface-raised:#222222/);
    expect(tokensCss).toMatch(/:root\[data-theme="Light"\]\{[^}]*--surface-base:#F8F8F8/);
    expect(tokensCss).toMatch(/:root\[data-theme="Light"\]\{[^}]*--surface-raised:#EBEBEB/);
    expect(tokensCss).toMatch(/--size-row-nav:28px/);
    expect(tokensCss).toMatch(/--size-row:32px/);
    expect(tokensCss).toMatch(/--typescale-reading-body-size:16px/);
    expect(tokensCss).toMatch(/--typescale-reading-body-line-height:28px/);
  });

  it('contains zero abolished density-axis variables', () => {
    expect(tokensCss).not.toContain('-standard');
    expect(tokensCss).not.toContain('-compact');
  });
});
