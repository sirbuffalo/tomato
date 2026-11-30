// The one function every call to a SIGN-IN PROVIDER goes through: the token endpoints, key sets and GitHub's API (architecture 10.2: "All calls to the
// provider go through the registry's Fetch interface"). (The git reader has its own seam, src/seams/http.ts, with its own guard rules.)
// Production passes `fetch`; tests pass a fake server (test/fakes/fake-providers.ts) and a test that reaches any other address fails.
export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;
