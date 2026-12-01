# Quiz Worker deployment

The public quiz page calls `https://hurup-groq-proxy.nkrash91.workers.dev/`.
The Worker uses `gpt-oss-120b` and reads the existing `KRUTRIM_API_KEY` secret.
Never place that key in `qnagen.html` or this repository.

From this directory, deploy the Worker with Wrangler after signing in to the
Cloudflare account that owns `hurup-groq-proxy`:

```sh
npx wrangler secret put KRUTRIM_API_KEY
npx wrangler deploy
```

If the production secret already exists, the first command is unnecessary.
The `wrangler.toml` file configures an approximate limit of 100 quiz requests
per client IP per minute. The Worker accepts browser requests from `hurup.in`
and `kineblox.com` (including `www`) and from local `file://` pages for testing.
Remove the `null` origin from `ALLOWED_ORIGINS` when local-file testing is no
longer needed.

After deployment, visit `/health`. It should report version `2026-12-01-1`.
Then publish the updated `qnagen.html` for visitors. A GET response that says
`Krutrim 120B Proxy is running!` is the older deployed Worker.

The Worker cannot make Krutrim respond faster. The page reduces repeated
generation by repairing only conflicting answer rows and reusing completed
batches when a visitor retries.
