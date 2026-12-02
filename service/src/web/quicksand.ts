import quicksandBold from './fonts/quicksand-bold.woff2';

export const QUICKSAND_PATH = '/assets/fonts/quicksand-bold.woff2';

export function serveQuicksand(): Response {
  return new Response(quicksandBold, {
    headers: {
      'content-type': 'font/woff2',
      'cache-control': 'public, max-age=86400',
      'cross-origin-resource-policy': 'same-origin',
    },
  });
}
