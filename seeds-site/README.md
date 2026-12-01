# Tomato Seeds public introduction

This independent static site is an interim introduction, not the registry service. It has no account, index, API, storage or staging bindings. Keep `404.html` in the deployed directory so missing registry paths return 404 rather than the introduction.

The Cloudflare Pages project `tomato-seeds-public` uses Direct Upload, production branch `main`. From an authorized Cloudflare account with Wrangler installed, deploy this directory with:

```sh
wrangler pages deploy seeds-site --project-name tomato-seeds-public --branch main
```

The Direct Upload project cannot be converted to Git integration; a new Pages project or a CI Direct Upload workflow would be needed for automatic deployment. To roll back, use the previous Pages production deployment in the Cloudflare dashboard; to remove the public site, detach the custom domain and remove its associated DNS record after coordinating the change. Do not alter the private staging Worker or its resources.
