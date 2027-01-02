# mobile-deploy-hub-apple-review (desk)

Once an hour, `tools/apple-review-watch.mjs` asks App Store Connect where every one of our apps stands and compares that
with the last answer (`~/.local/state/mobile-deploy-hub/apple-review.json`).

- A version changed state: one ntfy notice ("Green In Between 1.0 IOS: in review").
- Apple refused an app: also one high-priority ticket on this board, which is worked by [docs/apple-review.md](../../docs/apple-review.md).
  A refusal that stands gets no second ticket; the next one does.
- An app Apple would not answer for keeps its last standing, and the run fails so that Candybar shows it.

The first run only remembers. Adding an app in App Store Connect is enough for it to be watched.
It runs the installed tree, so a change reaches it with the next hub release and `mise run hosts:install`.
It reads Apple with the App Manager key and never writes there.

```sh
candybar register -n mobile-deploy-hub-apple-review   # created disabled
candybar resume mobile-deploy-hub-apple-review        # after a release that contains the tool is installed
candybar run mobile-deploy-hub-apple-review --wait    # safe at any time
```
