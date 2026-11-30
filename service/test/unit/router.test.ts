import { describe, expect, it } from 'vitest';
import { ApiError, json } from '../../src/errors';
import { Router } from '../../src/router';

const req = (path: string, method = 'GET') => new Request('https://seeds.test' + path, { method });

function build() {
  return new Router<{ tag: string }>()
    .get('/seeds/:owner/:name', ({ params, ctx }) => json({ ...params, tag: ctx.tag }))
    .post('/seeds/:owner/:name/refresh', ({ params }) => json({ refreshed: params.name }, 202))
    .delete('/seeds/:owner/:name', () => json({ deleted: true }))
    .get('/a/', () => json({ a: true }));
}

describe('router', () => {
  it('matches exact segments and :params, and passes the context', async () => {
    const res = await build().dispatch(req('/seeds/dave/thing'), { tag: 'x' });
    expect(await res.json()).toEqual({ owner: 'dave', name: 'thing', tag: 'x' });
  });

  it('percent-decodes a parameter and ignores a trailing slash', async () => {
    const r = build();
    expect(await (await r.dispatch(req('/seeds/dave/a%20b'), { tag: '' })).json()).toMatchObject({ name: 'a b' });
    expect(await (await r.dispatch(req('/a'), { tag: '' })).json()).toEqual({ a: true });
  });

  it('never matches an empty parameter', async () => {
    await expect(build().dispatch(req('/seeds//thing'), { tag: '' })).rejects.toMatchObject({ status: 404 });
  });

  it('is 404 for an unknown path and 405 with Allow for a known path and a wrong method', async () => {
    const r = build();
    await expect(r.dispatch(req('/nope'), { tag: '' })).rejects.toMatchObject({ status: 404, code: 'not_found' });
    const e = (await r.dispatch(req('/seeds/dave/thing', 'PUT'), { tag: '' }).catch((x) => x)) as ApiError;
    expect(e.status).toBe(405);
    expect(e.headers.allow).toBe('DELETE, GET, HEAD');
  });

  it('refuses a malformed percent escape as 400', async () => {
    await expect(build().dispatch(req('/seeds/%E0%A4%A/x'), { tag: '' })).rejects.toMatchObject({ status: 400, code: 'bad_path' });
  });

  it('routes the same path by method', async () => {
    const r = build();
    expect((await r.dispatch(req('/seeds/d/t/refresh', 'POST'), { tag: '' })).status).toBe(202);
    expect(await (await r.dispatch(req('/seeds/d/t', 'DELETE'), { tag: '' })).json()).toEqual({ deleted: true });
  });
});
