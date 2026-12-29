# Official PluginBundle examples

Each directory is a complete API v2 bundle. Its L1 tool processes only the supplied text. Redact sensitive logs and diffs before sharing them.

| Directory | Tool | What to try |
| --- | --- | --- |
| `service-health-monitor` | `parse_service_log` | Open **Service health** in the right drawer and inspect the sample. It has one error, one warning and one 5xx line. The tool counts nonblank lines and returns up to five error samples of 240 characters each. |
| `git-pr-review-helper` | `analyze_diff_risk` | Run the manifest sample to see a high-risk auth finding. Follow `skills/pr-review.md` to check the diff and test the change. |
| `vision-ocr-profile-helper` | `normalize_ocr_text` | Pass `text` to collapse extra blank lines and remove spaces between CJK characters. Preserve paragraph breaks when joining wrapped lines. |

## Import and verify

From the repository root, run the following with Node.js 22. Replace the directory name to pack each example. The output is the JSON request body for `POST /api/v2/plugin-bundles/import`.

```sh
node examples/plugin-bundles/pack.mjs service-health-monitor
```

For example, in Bash with `BASE_URL` set to your server origin and `HARNESS_AUTH_TOKEN` set for authentication, use

```sh
node examples/plugin-bundles/pack.mjs service-health-monitor |
  curl --fail-with-body -H "Authorization: Bearer $HARNESS_AUTH_TOKEN" \
    -H 'Content-Type: application/json' --data-binary @- "$BASE_URL/api/v2/plugin-bundles/import"
```

Check `GET /api/v2/plugin-bundles` for a mounted bundle and `GET /api/v2/ui-plugins/panels` for the health panel. Use the manifest's `sampleInput` when invoking each tool. No restart is required.

For OCR, save `{"values":{"joinWrappedLines":true,"normalizePunctuation":false}}` with `PUT /api/v2/plugin-bundles/official:vision-ocr-profile-helper/settings`. Read the same URL with GET and pass `settings.values` as the L1 argument `settings` alongside `text`. L1 requires explicit inputs. Top-level booleans override the profile for one invocation. The defaults preserve single line breaks and convert common full-width punctuation to ASCII.

## Upgrade, roll back and remove

1. Repeat the import with `service-health-monitor-v1.1.0`. Check `GET /api/v2/plugin-bundles/official:service-health-monitor/lifecycle` for active version `1.1.0`. Run the tool on `INFO latency=123ms`. The new nearest-rank `p95LatencyMs` is 123, or null for logs without samples.
2. POST `{"version":"1.0.0"}` to `/api/v2/plugin-bundles/official:service-health-monitor/rollback`. Check the active version and repeat the call. The latency field should be absent.
3. Send `DELETE /api/v2/plugin-bundles/<id>` using the manifest ID. Verify that the tools and any panel disappear. To clear stored settings and KV data as well, use `DELETE /api/v2/plugin-bundles/<id>/data` before uninstalling.
