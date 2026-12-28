import { describe, expect, it } from 'vitest';
import { layoutMargin, marginAnchor } from '../src/core/margin-layout';

describe('margin notes', () => {
  it('places notes next to their own column', () => {
    expect(marginAnchor([{x:.1,y:.2,w:.3,h:.02}])).toMatchObject({side:'left',x:.1});
    expect(marginAnchor([{x:.6,y:.2,w:.2,h:.02}])).toMatchObject({side:'right',x:.8});
  });
  it('chooses an outer edge on the first line of a multiline note', () => {
    expect(marginAnchor([{x:.12,y:.2,w:.25,h:.03},{x:.08,y:.24,w:.31,h:.03}])).toMatchObject({side:'left',x:.12});
    expect(marginAnchor([])).toBeNull();
  });
  it('preserves vertical order, avoids overlap and stays on the page', () => {
    const a=layoutMargin([{id:'c',anchor:97,height:36},{id:'a',anchor:90,height:36},{id:'b',anchor:94,height:36}],100);
    expect(a.map(x=>x.id)).toEqual(['a','b','c']);
    expect(a[0].top).toBeGreaterThanOrEqual(0);
    for(let i=1;i<a.length;i++) expect(a[i].top).toBeGreaterThanOrEqual(a[i-1].top+a[i-1].size-1e-8);
    expect(a[2].top+a[2].size).toBeLessThanOrEqual(100);
  });
  it('keeps a sparse note near its text', () => {
    expect(layoutMargin([{id:'a',anchor:60,height:40}],160)[0].top).toBe(40);
  });
});
